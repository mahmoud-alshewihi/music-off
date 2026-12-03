/**
 * rnnoise-worker.js - the model worker.
 *
 * Loads RNNoise (Xiph.Org, BSD-3-Clause; WebAssembly build by @shiguredo/rnnoise-wasm, Apache-2.0)
 * and runs every frame through chain.js. Audio arrives and leaves through two ring buffers in
 * shared memory, so the audio thread never waits on this thread to finish a postMessage round trip.
 *
 * Any failure in here is reported to the offscreen document, which stops the session and gives the
 * tab its own audio back. A dead worker must never leave the user with silence.
 */

import { Rnnoise } from './vendor/rnnoise.js';
import { FrameChain, CHANNELS } from './chain.js';
import { FRAME } from './dsp.js';

const FRAME_SAMPLES = FRAME * CHANNELS;
const RING_HEADER = 8;

let chain = null;
let model = null;
let ringIn = null;
let ringOut = null;
let running = false;

const frameIn = new Float32Array(FRAME_SAMPLES);
const frameOut = new Float32Array(FRAME_SAMPLES);

function makeRing(sab) {
  const capacity = (sab.byteLength - RING_HEADER) / 4;
  return {
    capacity: capacity,
    write: new Uint32Array(sab, 0, 1),
    read: new Uint32Array(sab, 4, 1),
    // Atomics.wait/waitAsync only accept an Int32Array or BigInt64Array, so the wait handle is its
    // own view over the same four bytes as `write`.
    notify: new Int32Array(sab, 0, 1),
    data: new Float32Array(sab, RING_HEADER, capacity)
  };
}

function filled(ring) {
  const w = Atomics.load(ring.write, 0);
  const r = Atomics.load(ring.read, 0);
  return (w + ring.capacity - r) % ring.capacity;
}

function room(ring) {
  return ring.capacity - 1 - filled(ring);
}

function readRing(ring, target, count) {
  const r = Atomics.load(ring.read, 0);
  for (let i = 0; i < count; i++) target[i] = ring.data[(r + i) % ring.capacity];
  Atomics.store(ring.read, 0, (r + count) % ring.capacity);
}

function writeRing(ring, source, count) {
  const w = Atomics.load(ring.write, 0);
  for (let i = 0; i < count; i++) ring.data[(w + i) % ring.capacity] = source[i];
  Atomics.store(ring.write, 0, (w + count) % ring.capacity);
}

function pump() {
  while (running && filled(ringIn) >= FRAME_SAMPLES) {
    readRing(ringIn, frameIn, FRAME_SAMPLES);
    chain.process(frameIn, frameOut);
    if (room(ringOut) >= FRAME_SAMPLES) writeRing(ringOut, frameOut, FRAME_SAMPLES);
  }
}

/** Wait for the audio thread to say there is more to do. */
function idle(ms) {
  const seen = Atomics.load(ringIn.notify, 0);
  if (typeof Atomics.waitAsync === 'function') {
    const waited = Atomics.waitAsync(ringIn.notify, 0, seen, ms);
    return waited.async ? waited.value : null;
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  running = true;
  while (running) {
    pump();
    if (!running) break;
    const wait = idle(25);
    if (wait) await wait;
  }
}

function fail(err) {
  self.postMessage({ type: 'WORKER_ERROR', error: String((err && err.message) || err) });
}

self.onmessage = async (event) => {
  const msg = event.data || {};

  if (msg.type === 'init') {
    try {
      if (!model) model = await Rnnoise.load();
      const states = [model.createDenoiseState(), model.createDenoiseState()];
      chain = new FrameChain(states, { strength: msg.strength, protect: msg.protect, gate: msg.gate !== false });
      ringIn = makeRing(msg.inSab);
      ringOut = makeRing(msg.outSab);
      self.postMessage({ type: 'WORKER_READY' });
      run().catch(fail);
    } catch (err) {
      fail(err);
    }
    return;
  }

  if (msg.type === 'strength' && chain) chain.setStrength(msg.value);
  if (msg.type === 'protect' && chain) chain.setProtect(msg.value);
  if (msg.type === 'gate' && chain) chain.setGate(msg.value);
  if (msg.type === 'stop') {
    running = false;
    if (ringIn) Atomics.notify(ringIn.notify, 0);
  }
};
