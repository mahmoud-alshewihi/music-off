/**
 * page-bridge.js - AudioWorklet that runs inside the page.
 *
 * It cuts the page's audio into the model's 480-sample frames and plays back what comes out of the
 * engine. There is no shared memory here (pages are not cross-origin isolated), so frames travel by
 * message with transferred buffers, and each one takes a round trip through the extension.
 *
 * That round trip is not instant, so the processed frames are played from a small buffer: playback
 * only starts once enough of them have arrived, which keeps the output continuous instead of
 * stuttering between "processed" and "original". Until then - and if the buffer ever runs dry - the
 * page's own audio passes through, so a page is never left quiet because of us.
 */

const TARGET_DEPTH = 12;       // 120 ms of processed audio held back to absorb the round trip
const MAX_DEPTH = 24;          // beyond this the buffer is trimmed so latency cannot grow

class PageBridge extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const cfg = (options && options.processorOptions) || {};
    this.frame = cfg.frame || 512;
    this.channels = cfg.channels || 2;
    this.batchFrames = cfg.batch || 4;
    this.batch = [];
    this.pending = new Float32Array(this.frame * this.channels);
    this.fill = 0;
    this.cur = null;        // the frame being played out
    this.pos = this.frame;  // full, so the first quantum fetches a frame instead of idling           // how far into it playback has got, in frames of the model's size
    this.quanta = 0;        // render quanta seen, so underruns can be reported as a fraction
    this.queue = [];
    this.primed = false;
    this.played = 0;
    this.underruns = 0;
    this.passthroughFrames = 0;
    this.received = 0;
    this.lastReport = 0;
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      this.lastMsg = { t: String(msg.type), ft: typeof msg.frame, f32: msg.frame instanceof Float32Array, len: msg.frame && msg.frame.length, keys: msg.frame && typeof msg.frame === 'object' ? Object.keys(msg.frame).slice(0, 3).join(',') : '' };
      if (msg.type === 'frame' && msg.frame) {
        // A message carries several frames at once; split them back into single frames here.
        const samples = this.frame * this.channels;
        const parts = msg.frame.length / samples;
        for (let i = 0; i < parts; i++) {
          const part = msg.frame.subarray ? msg.frame.subarray(i * samples, (i + 1) * samples) : msg.frame.slice(i * samples, (i + 1) * samples);
          this.received++;
          if (this.queue.length < MAX_DEPTH) this.queue.push(part);
          else { this.queue.shift(); this.queue.push(part); }
        }
      } else if (msg.type === 'ping') {
        this.port.postMessage({ type: 'pong', n: this.received });
      } else if (msg.type === 'align') {
        // The page is about to hand its audio over. Everything queued is older than what is being
        // played right now, so holding it would put the processed stream behind the picture and the
        // crossfade would be heard as the music doubling. Keep the newest frame and drop the rest:
        // that leaves the processed stream about 20 ms behind the page instead of about 130 ms.
        if (this.queue.length > 1) this.queue.splice(0, this.queue.length - 1);
      } else if (msg.type === 'reset') {
        this.queue.length = 0;
        this.primed = false;
      }
    };
  }

  report(force) {
    const now = currentTime;
    // While the page is still being brought up, report ten times a second: the content script only
    // switches to processed audio once it sees the frame count, and a one-second report interval
    // added most of a second of unprocessed audio at the top of every video.
    const interval = this.played < 60 ? 0.1 : 1;
    if (!force && now - this.lastReport < interval) return;
    this.lastReport = now;
    this.port.postMessage({
      type: 'stats',
      played: this.played,
      received: this.received,
      underruns: this.underruns,
      quanta: this.quanta,
      passthrough: this.passthroughFrames,
      queued: this.queue.length,
      primed: this.primed,
      outRms: this.lastRms || 0,
      inRms: this.lastInRms || 0,
      lastMsg: this.lastMsg || null
    });
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    const quantum = output[0] ? output[0].length : 128;

    if (input && input[0]) {
      const left = input[0];
      const right = input[1] || input[0];
      for (let i = 0; i < quantum; i++) {
        this.pending[this.fill * this.channels] = left[i];
        this.pending[this.fill * this.channels + 1] = right[i];
        this.fill++;
        if (this.fill === this.frame) {
          this.batch.push(this.pending.slice());
          this.fill = 0;
          if (this.batch.length >= this.batchFrames) {
            const all = new Float32Array(this.batchFrames * this.frame * this.channels);
            for (let b = 0; b < this.batch.length; b++) all.set(this.batch[b], b * this.frame * this.channels);
            this.batch = [];
            this.port.postMessage({ type: 'frame', frame: all }, [all.buffer]);
          }
        }
      }
    }

    // Wait for a real buffer before playing processed audio: starting on the first frame that
    // arrives means playing one frame and then falling back to the page for the next.
    if (!this.primed && this.queue.length >= TARGET_DEPTH) {
      this.primed = true;
      this.report(true);
    }
    if (this.primed && this.queue.length > TARGET_DEPTH + 8) {
      this.queue.shift();   // the engine is ahead of realtime: keep the delay from growing
    }

    // Playback has to read a 512-sample frame across four 128-sample render quanta. Taking one
    // frame per quantum played only its first 128 samples and threw the rest away, which starved the
    // queue and made the output repeat held frames.
    let sum = 0, insum = 0;
    for (let i = 0; i < quantum; i++) {
      if (this.pos >= this.frame) {
        const next = this.primed && this.queue.length ? this.queue.shift() : null;
        if (next) {
          this.cur = next;
          this.pos = 0;
          this.played++;
        } else if (this.cur) {
          // Nothing new: repeat the frame already in hand rather than dropping to silence, and ask
          // again as soon as it runs out.
          this.underruns++;
          this.pos = 0;
        } else {
          this.pos = this.frame;   // nothing to play yet: keep asking on the next quantum
        }
      }
      let l, r;
      if (this.cur) {
        l = this.cur[this.pos * 2];
        r = this.cur[this.pos * 2 + 1];
        this.pos++;
      } else {
        this.passthroughFrames++;
        l = input && input[0] ? input[0][i] : 0;
        r = input && (input[1] || input[0]) ? (input[1] || input[0])[i] : l;
      }
      sum += l * l;
      if (input && input[0]) { const d = input[0][i]; insum += d * d; }
      if (output[0]) output[0][i] = l;
      if (output[1]) output[1][i] = r;
    }
    this.lastRms = Math.sqrt(sum / quantum);
    this.lastInRms = Math.sqrt(insum / quantum);
    this.quanta += quantum;
    this.report(false);
    return true;
  }
}

registerProcessor('page-bridge', PageBridge);
