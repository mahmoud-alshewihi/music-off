/**
 * audio-bridge.js - AudioWorklet that moves audio between the graph and the model worker.
 *
 * The worklet receives 128-sample render quanta and hands the worker whole 480-sample frames
 * (10 ms at 48 kHz, the model's frame size) through a SharedArrayBuffer ring, then plays back
 * whatever the worker has produced. Nothing is processed here; this is only plumbing.
 */

class Bridge extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const cfg = options.processorOptions;
    this.frame = cfg.frame | 0;
    this.channels = cfg.channels | 0;
    this.discard = cfg.discard | 0;   // startup samples to drop so the model delay is not audible
    this.inSab = cfg.inSab;
    this.outSab = cfg.outSab;
    this.capacity = (this.inSab.byteLength - 8) / 4;
    this.inWrite = new Uint32Array(this.inSab, 0, 1);
    this.inRead = new Uint32Array(this.inSab, 4, 1);
    this.inData = new Float32Array(this.inSab, 8, this.capacity);
    this.outWrite = new Uint32Array(this.outSab, 0, 1);
    this.outRead = new Uint32Array(this.outSab, 4, 1);
    this.outData = new Float32Array(this.outSab, 8, this.capacity);
    this.pending = new Float32Array(this.frame * this.channels);
    this.pendingFill = 0;
    this.playBuffer = new Float32Array(this.frame * this.channels);
    this.playFill = 0;
    this.playRead = 0;
    this.playing = false;
    this.port.postMessage({ type: 'BRIDGE_READY' });
  }

  freeIn() {
    const w = Atomics.load(this.inWrite, 0);
    const r = Atomics.load(this.inRead, 0);
    return this.capacity - 1 - ((w + this.capacity - r) % this.capacity);
  }

  pushIn(samples) {
    const w = Atomics.load(this.inWrite, 0);
    for (let i = 0; i < samples.length; i++) this.inData[(w + i) % this.capacity] = samples[i];
    Atomics.store(this.inWrite, 0, (w + samples.length) % this.capacity);
  }

  availableOut() {
    const w = Atomics.load(this.outWrite, 0);
    const r = Atomics.load(this.outRead, 0);
    return (w + this.capacity - r) % this.capacity;
  }

  popOut(target, count) {
    const r = Atomics.load(this.outRead, 0);
    const take = Math.min(count, this.availableOut());
    for (let i = 0; i < take; i++) target[i] = this.outData[(r + i) % this.capacity];
    Atomics.store(this.outRead, 0, (r + take) % this.capacity);
    return take;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    const quantum = output[0] ? output[0].length : 128;

    if (input && input[0]) {
      const left = input[0];
      const right = input[1] || input[0];
      for (let i = 0; i < quantum; i++) {
        this.pending[this.pendingFill * this.channels] = left[i];
        this.pending[this.pendingFill * this.channels + 1] = right[i];
        this.pendingFill++;
        if (this.pendingFill === this.frame) {
          if (this.freeIn() >= this.frame * this.channels) {
            this.pushIn(this.pending);
            Atomics.notify(new Int32Array(this.inSab, 0, 1), 0);
          }
          this.pendingFill = 0;
        }
      }
    }

    // Play the processed stream. Until the worker has a frame ready, output stays silent rather
    // than repeating stale audio.
    for (let i = 0; i < quantum; i++) {
      while (this.playRead >= this.playFill) {
        const got = this.popOut(this.playBuffer, this.frame * this.channels);
        if (got <= 0) break;
        this.playFill = got;
        this.playRead = 0;
        if (this.discard > 0) {
          const drop = Math.min(this.discard, got);
          this.playRead = drop;
          this.discard -= drop;
        }
      }
      if (this.playRead >= this.playFill) break;
      if (!this.playing) {
        // The first real sample has left the model. Until this point the extension has nothing to
        // play, so the tab keeps its own audio and the user never sits in silence.
        this.playing = true;
        this.port.postMessage({ type: 'BRIDGE_PLAYING' });
      }
      const l = this.playBuffer[this.playRead];
      const r = this.playBuffer[this.playRead + 1] || l;
      this.playRead += this.channels;
      if (output[0]) output[0][i] = l;
      if (output[1]) output[1][i] = r;
    }
    return true;
  }
}

registerProcessor('audio-bridge', Bridge);
