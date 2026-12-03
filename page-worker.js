/**
 * page-worker.js - the model worker for the page path.
 *
 * Loads RNNoise (Xiph.Org, BSD-3-Clause; WebAssembly build by @shiguredo/rnnoise-wasm, Apache-2.0)
 * and runs every frame through chain.js. Frames arrive by message from the content script, which
 * relays them from the worklet.
 *
 * Any failure is reported back, and the page goes back to its own audio.
 */

import { Rnnoise } from './vendor/rnnoise.js';
import { FrameChain, CHANNELS } from './chain.js';
import { FRAME } from './dsp.js';

const FRAME_SAMPLES = FRAME * CHANNELS;

let chain = null;
let model = null;

function fail(err) {
  self.postMessage({ type: 'error', error: String((err && err.message) || err) });
}

self.onmessage = async (event) => {
  const msg = event.data || {};

  if (msg.type === 'init') {
    try {
      if (!model) model = await Rnnoise.load();
      const states = [model.createDenoiseState(), model.createDenoiseState()];
      chain = new FrameChain(states, { strength: msg.strength, protect: msg.protect, gate: msg.gate !== false });
      self.postMessage({ type: 'ready' });
    } catch (err) {
      fail(err);
    }
    return;
  }

  if (msg.type === 'strength' && chain) { chain.setStrength(msg.value); return; }
  if (msg.type === 'protect' && chain) { chain.setProtect(msg.value); return; }
  if (msg.type === 'gate' && chain) { chain.setGate(msg.value); return; }

  if (msg.type === 'frame' && chain && msg.frame) {
    try {
      const out = new Float32Array(FRAME_SAMPLES);
      chain.process(msg.frame, out);
      self.postMessage({ type: 'frame', frame: out }, [out.buffer]);
    } catch (err) {
      fail(err);
    }
  }
};
