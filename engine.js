/**
 * engine.js - the speech/music separator.
 *
 * FastEnhancer (https://github.com/aask1357/fastenhancer, MIT, Copyright (c) 2025 AHN Sung Hwan)
 * run with onnxruntime-web (MIT) on WebAssembly. The model takes one channel of 512 float samples
 * at 48 kHz plus five state tensors and returns the same 512 samples with the music taken out.
 *
 * Frame size is the model's: 512 samples, 10.67 ms at 48 kHz. That is why the whole path is 512 and
 * not the 480 the earlier engine used.
 *
 * The model's output is one frame late: an impulse fed at sample n comes out at sample n + 512
 * (measured, not assumed). This class therefore keeps a one-frame output queue, so every frame that
 * leaves `process()` is the model's answer for the frame before the one just fed. The delay is a
 * constant 512 samples, it never grows, and `flush()` empties the queue at the end so the last frame
 * of audio is not lost.
 *
 * State is per channel and per stream: `fork()` gives a stream its own caches on the shared session.
 */

import * as ort from './vendor/ort/ort.wasm.min.mjs';

export const FRAME = 512;
export const CHANNELS = 2;
export const DELAY_SAMPLES = FRAME;
// Frames carried in one message between the page and the engine. One frame per round trip cannot
// keep up: the trip costs more than the model, so the worklet starves. Four frames is 42.7 ms of
// audio per trip against about 18 ms of model time.
export const BATCH_FRAMES = 2;

const CACHE_SHAPES = [[1, 512], [1, 512], [1, 48, 48], [1, 48, 48], [1, 48, 48]];
const hasChrome = () => typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.getURL;
const assetUrl = (rel) => (hasChrome() ? chrome.runtime.getURL(rel) : new URL(rel, import.meta.url).pathname);
const MODEL_URL = () => assetUrl('models/fastenhancer_s.onnx');

// The bundle and its .wasm sit side by side in vendor/ort. In the extension the URL has to be an
// absolute chrome-extension:// address; the Node test harness gets the same directory as a path.
ort.env.wasm.wasmPaths = assetUrl('vendor/ort/');
// The offscreen document is not cross-origin isolated, so SharedArrayBuffer is unavailable and a
// multi-threaded build would refuse to start. One thread, measured at about 3 ms per frame.
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

const size = (shape) => shape.reduce((a, b) => a * b, 1);

function silentFrame() {
  return new Float32Array(FRAME);
}

export class FastEnhancer {
  constructor(session) {
    this.session = session;
    this.reset();
  }

  /** One stream's own state: caches per channel plus the one-frame output queue. */
  fork() {
    return new FastEnhancer(this.session);
  }

  reset() {
    this.caches = CACHE_SHAPES.map((shape) => new ort.Tensor('float32', new Float32Array(size(shape)), shape));
    this.prev = [null];
    this.primed = false;
    this.frames = 0;
  }

  async runChannel(ch, input) {
    const feed = { wav_in: new ort.Tensor('float32', input, [1, FRAME]) };
    const caches = this.caches;
    for (let i = 0; i < caches.length; i++) feed['cache_in_' + i] = caches[i];
    const out = await this.session.run(feed);
    for (let i = 0; i < caches.length; i++) this.caches[i] = out['cache_out_' + i];
    return out.wav_out.data;
  }

  /**
   * @param {Float32Array} input interleaved stereo, FRAME * CHANNELS samples
   * @param {Float32Array} output interleaved stereo, same length; written in place
   *
   * The model is mono, so one channel is enough: running both doubles the cost for a separation the
   * two channels agree on. The left channel is processed and its result goes to both outputs.
   */
  async process(input, output) {
    if (!this.primed) {
      // Feed one silent frame first. Without it the first thing the queue holds is the model's own
      // start-up frame and the first 10 ms of real audio would be a gap.
      await this.runChannel(0, silentFrame());
      this.primed = true;
    }
    const mono = new Float32Array(FRAME);
    for (let i = 0; i < FRAME; i++) mono[i] = input[i * CHANNELS];
    const result = await this.runChannel(0, mono);
    const frame = this.prev[0];
    for (let i = 0; i < FRAME; i++) {
      const v = frame ? frame[i] : 0;
      output[i * CHANNELS] = v;
      output[i * CHANNELS + 1] = v;
    }
    this.prev[0] = result;
    this.frames++;
    return output;
  }

  /** The tail still sitting in the output queue, or null when there is nothing left to emit. */
  flush() {
    const frame = this.prev[0];
    if (!frame) return null;
    const out = new Float32Array(FRAME * CHANNELS);
    for (let i = 0; i < FRAME; i++) { out[i * CHANNELS] = frame[i]; out[i * CHANNELS + 1] = frame[i]; }
    this.prev = [null, null];
    return out;
  }
}

let shared = null;

/**
 * One session for the whole document; each stream forks its own state from it. `source` is the
 * model URL in the extension, and the model bytes in the Node test harness, where onnxruntime
 * cannot resolve a relative path.
 */
export function loadShared(source) {
  if (!shared) {
    shared = ort.InferenceSession.create(source || MODEL_URL(), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    }).then(async (session) => {
      const engine = new FastEnhancer(session);
      // Run a few silent frames now, while nothing is waiting on them. The first frames after a
      // session is created take several times longer than the steady state, and that delay used to
      // land on the first real audio of the page.
      const silent = new Float32Array(FRAME * CHANNELS);
      const scratch = new Float32Array(FRAME * CHANNELS);
      for (let i = 0; i < 12; i++) await engine.process(silent, scratch);
      return engine;
    });
    shared.catch(() => { shared = null; });
  }
  return shared;
}
