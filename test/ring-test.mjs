/**
 * ring-test.mjs - drives the real worker file the way the worklet does.
 *
 *   node test/ring-test.mjs
 *
 * It loads rnnoise-worker.js with a small shim for `self`, pushes frames into the shared in-ring,
 * and checks that processed frames come back out of the out-ring. This is the path that has to work
 * for the extension to make any sound at all.
 */

import assert from 'assert';

globalThis.WorkerGlobalScope = class {};
globalThis.window = globalThis;

const messages = [];
globalThis.self = {
  onmessage: null,
  postMessage(msg) { messages.push(msg); }
};

const FRAME = 480;
const CHANNELS = 2;
const RING_FRAMES = 24;
const HEADER = 8;
const CAPACITY = RING_FRAMES * FRAME * CHANNELS;

function makeSab() {
  return new SharedArrayBuffer(HEADER + CAPACITY * 4);
}

const inSab = makeSab();
const outSab = makeSab();

const inWrite = new Uint32Array(inSab, 0, 1);
const inRead = new Uint32Array(inSab, 4, 1);
const inData = new Float32Array(inSab, HEADER, CAPACITY);
const outWrite = new Uint32Array(outSab, 0, 1);
const outRead = new Uint32Array(outSab, 4, 1);
const outData = new Float32Array(outSab, HEADER, CAPACITY);
const inNotify = new Int32Array(inSab, 0, 1);

const filled = (w, r) => (Atomics.load(w, 0) + CAPACITY - Atomics.load(r, 0)) % CAPACITY;

await import(new URL('../rnnoise-worker.js', import.meta.url).href);

assert.ok(globalThis.self.onmessage, 'the worker registered an onmessage handler');

globalThis.self.onmessage({ data: { type: 'init', inSab, outSab, strength: 90, protect: true } });

const deadline = Date.now() + 30000;
while (!messages.some((m) => m.type === 'WORKER_READY' || m.type === 'WORKER_ERROR') && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 50));
}

const failed = messages.find((m) => m.type === 'WORKER_ERROR');
assert.ok(!failed, 'worker reported an error: ' + (failed && failed.error));
assert.ok(messages.some((m) => m.type === 'WORKER_READY'), 'worker never became ready');

// Push 100 frames of a 1 kHz tone, the same shape the worklet writes.
const frame = new Float32Array(FRAME * CHANNELS);
let phase = 0;
const totalFrames = 100;
for (let f = 0; f < totalFrames; f++) {
  for (let i = 0; i < FRAME; i++) {
    const v = 0.3 * Math.sin(2 * Math.PI * 1000 * (phase / 48000));
    phase++;
    frame[i * CHANNELS] = v;
    frame[i * CHANNELS + 1] = v;
  }
  const w = Atomics.load(inWrite, 0);
  for (let i = 0; i < frame.length; i++) inData[(w + i) % CAPACITY] = frame[i];
  Atomics.store(inWrite, 0, (w + frame.length) % CAPACITY);
  Atomics.notify(inNotify, 0);
  await new Promise((r) => setTimeout(r, 12));
}

const outDeadline = Date.now() + 15000;
while (filled(outWrite, outRead) < 5 * FRAME * CHANNELS && Date.now() < outDeadline) {
  await new Promise((r) => setTimeout(r, 50));
}

const available = filled(outWrite, outRead);
assert.ok(available >= 5 * FRAME * CHANNELS, 'too few processed frames came back (got ' + available + ' samples)');

// The model answers two frames late, so the first two frames out are its lead-in and carry nothing.
// Read the last full frame that came back instead.
const block = new Float32Array(FRAME * CHANNELS);
const frames = Math.floor(available / (FRAME * CHANNELS));
const r = (Atomics.load(outRead, 0) + (frames - 1) * FRAME * CHANNELS) % CAPACITY;
for (let i = 0; i < block.length; i++) block[i] = outData[(r + i) % CAPACITY];

let sum = 0;
for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
const rms = Math.sqrt(sum / block.length);
const errors = messages.filter((m) => m.type === 'WORKER_ERROR');
assert.strictEqual(errors.length, 0, 'worker reported an error while running: ' + JSON.stringify(errors[0]));
assert.ok(Number.isFinite(rms), 'output is not finite');
assert.ok(rms > 0.001, 'output is silent (rms ' + rms + ')');

globalThis.self.onmessage({ data: { type: 'stop' } });
console.log('ring test passed: frames in -> frames out, output rms ' + rms.toFixed(4));
