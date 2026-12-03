/**
 * page-bridge.js - AudioWorklet that runs inside the page.
 *
 * It cuts the page's audio into the model's 480-sample frames and plays back what comes out of the
 * worker. There is no shared memory here (pages are not cross-origin isolated), so frames travel by
 * message with transferred buffers.
 *
 * If the worker has nothing ready - at startup, after a failure, or during an underrun - the worklet
 * plays the page's own audio instead of silence. The page is never left quiet because of us.
 */

class PageBridge extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const cfg = (options && options.processorOptions) || {};
    this.frame = cfg.frame || 480;
    this.channels = cfg.channels || 2;
    this.pending = new Float32Array(this.frame * this.channels);
    this.fill = 0;
    this.queue = [];
    this.silent = 0;
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'frame' && msg.frame) {
        if (this.queue.length < 8) this.queue.push(msg.frame);
      } else if (msg.type === 'reset') {
        this.queue.length = 0;
      }
    };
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
          const copy = this.pending.slice();
          this.port.postMessage({ type: 'frame', frame: copy }, [copy.buffer]);
          this.fill = 0;
        }
      }
    }

    const frame = this.queue.length ? this.queue.shift() : null;
    if (frame) {
      for (let i = 0; i < quantum; i++) {
        const l = frame[i * 2];
        const r = frame[i * 2 + 1];
        if (output[0]) output[0][i] = l;
        if (output[1]) output[1][i] = r;
      }
    } else {
      // Nothing processed yet: pass the page audio through untouched.
      for (let i = 0; i < quantum; i++) {
        const l = input && input[0] ? input[0][i] : 0;
        const r = input && (input[1] || input[0]) ? (input[1] || input[0])[i] : l;
        if (output[0]) output[0][i] = l;
        if (output[1]) output[1][i] = r;
      }
    }
    return true;
  }
}

registerProcessor('page-bridge', PageBridge);
