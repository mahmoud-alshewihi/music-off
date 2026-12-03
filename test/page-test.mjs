/**
 * page-test.mjs - the in-page path: worklet and worker, run headless.
 *
 *   node test/page-test.mjs
 *
 * Checks that the worklet turns render quanta into model frames, that it plays what the worker sends
 * back, and that it passes the page's own audio through when the model has nothing ready (the rule
 * that keeps a video audible if anything fails).
 */

import assert from 'assert';

globalThis.WorkerGlobalScope = class {};
globalThis.window = globalThis;

// ---- worklet --------------------------------------------------------------

const posted = [];
globalThis.sampleRate = 48000;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = { postMessage: (msg, transfer) => posted.push(msg), onmessage: null };
  }
};
let Bridge = null;
globalThis.registerProcessor = (name, cls) => { if (name === 'page-bridge') Bridge = cls; };

await import(new URL('../page-bridge.js', import.meta.url).href);
assert.ok(Bridge, 'page-bridge registered a processor');

const bridge = new Bridge({ processorOptions: { frame: 480, channels: 2 } });
const quantum = 128;
const input = [new Float32Array(quantum), new Float32Array(quantum)];
const output = [new Float32Array(quantum), new Float32Array(quantum)];

// Pass-through first: no processed frame yet, so the page's own audio must come out.
for (let i = 0; i < quantum; i++) { input[0][i] = 0.25; input[1][i] = 0.25; }
bridge.process([input], [output]);
assert.ok(Math.abs(output[0][0] - 0.25) < 1e-6, 'with nothing processed the worklet must pass audio through');

// Fill a whole frame: 480 samples = 3.75 quanta, so after four more quanta a frame must be posted.
for (let q = 0; q < 4; q++) {
  for (let i = 0; i < quantum; i++) { input[0][i] = 0.1; input[1][i] = 0.1; }
  bridge.process([input], [output]);
}
const sentFrame = posted.find((m) => m.type === 'frame');
assert.ok(sentFrame, 'the worklet should post a frame to the worker');
assert.strictEqual(sentFrame.frame.length, 480 * 2);

// Feed a processed frame back: the worklet must play it instead of the input.
const processed = new Float32Array(480 * 2).fill(0.5);
bridge.port.onmessage({ data: { type: 'frame', frame: processed } });
bridge.process([input], [output]);
assert.ok(Math.abs(output[0][0] - 0.5) < 1e-6, 'the worklet must play the processed frame when it has one');

// ---- worker ---------------------------------------------------------------

const workerMessages = [];
globalThis.self = {
  onmessage: null,
  postMessage: (msg) => workerMessages.push(msg)
};

await import(new URL('../page-worker.js', import.meta.url).href);
assert.ok(globalThis.self.onmessage, 'page-worker registered an onmessage handler');

globalThis.self.onmessage({ data: { type: 'init', strength: 90, protect: true } });
const deadline = Date.now() + 30000;
while (!workerMessages.some((m) => m.type === 'ready' || m.type === 'error') && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 50));
}
const err = workerMessages.find((m) => m.type === 'error');
assert.ok(!err, 'worker error: ' + (err && err.error));
assert.ok(workerMessages.some((m) => m.type === 'ready'), 'worker never became ready');

const tone = new Float32Array(480 * 2);
for (let i = 0; i < 480; i++) {
  const v = 0.3 * Math.sin((2 * Math.PI * 440 * i) / 48000);
  tone[i * 2] = v;
  tone[i * 2 + 1] = v;
}
for (let f = 0; f < 20; f++) {
  const frame = new Float32Array(tone);
  globalThis.self.onmessage({ data: { type: 'frame', frame: frame } });
  await new Promise((r) => setTimeout(r, 2));
}
const outFrames = workerMessages.filter((m) => m.type === 'frame');
assert.ok(outFrames.length >= 15, 'expected processed frames back, got ' + outFrames.length);
const last = outFrames[outFrames.length - 1].frame;
let sum = 0;
for (let i = 0; i < last.length; i++) sum += last[i] * last[i];
assert.ok(Math.sqrt(sum / last.length) > 0.001, 'processed output is silent');

console.log('page test passed: pass-through, frame assembly, processed playback, worker round trip');
process.exit(0);
