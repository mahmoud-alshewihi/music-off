/**
 * bridge-test.mjs - runs the audio worklet headless.
 *
 *   node test/bridge-test.mjs
 *
 * Checks the two things that decide whether any sound comes out at all: input quanta are assembled
 * into whole model frames, and the first two output frames (the model's lead-in) are dropped without
 * adding latency.
 */

import assert from 'assert';

const posted = [];
globalThis.sampleRate = 48000;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = { postMessage: (msg) => posted.push(msg) };
  }
};
let Processor = null;
globalThis.registerProcessor = (name, cls) => {
  assert.strictEqual(name, 'audio-bridge');
  Processor = cls;
};

await import(new URL('../audio-bridge.js', import.meta.url).href);
assert.ok(Processor, 'the worklet registered a processor');

const FRAME = 480;
const CHANNELS = 2;
const RING_FRAMES = 24;
const HEADER = 8;
const CAPACITY = RING_FRAMES * FRAME * CHANNELS;

const inSab = new SharedArrayBuffer(HEADER + CAPACITY * 4);
const outSab = new SharedArrayBuffer(HEADER + CAPACITY * 4);

const outWrite = new Uint32Array(outSab, 0, 1);
const outData = new Float32Array(outSab, HEADER, CAPACITY);
const inWrite = new Uint32Array(inSab, 0, 1);
const inData = new Float32Array(inSab, HEADER, CAPACITY);

// Ten processed frames, frame k filled with (k + 1) / 10 so the order is easy to check.
for (let k = 0; k < 10; k++) {
  for (let i = 0; i < FRAME * CHANNELS; i++) outData[k * FRAME * CHANNELS + i] = (k + 1) / 10;
}
Atomics.store(outWrite, 0, (10 * FRAME * CHANNELS) % CAPACITY);

const bridge = new Processor({
  processorOptions: {
    frame: FRAME,
    channels: CHANNELS,
    inSab,
    outSab,
    discard: 2 * FRAME * CHANNELS
  }
});

const quantum = 128;
const input = [new Float32Array(quantum), new Float32Array(quantum)];
const output = [new Float32Array(quantum), new Float32Array(quantum)];

// First quantum: the two lead-in frames are dropped, so output starts at frame 2 (value 0.3).
bridge.process([input], [output]);
assert.ok(posted.some((m) => m.type === 'BRIDGE_PLAYING'), 'the worklet should report that it is playing');
for (let i = 0; i < quantum; i++) {
  assert.ok(Math.abs(output[0][i] - 0.3) < 1e-6, 'first sample should be frame 2 (0.3), got ' + output[0][i] + ' at ' + i);
}

// Feed input for 8 more quanta: 8 * 128 = 1024 samples, so at least two whole frames must be queued.
for (let q = 0; q < 8; q++) {
  for (let i = 0; i < quantum; i++) {
    const v = (q * quantum + i) / 48000;
    input[0][i] = v;
    input[1][i] = v;
  }
  bridge.process([input], [output]);
}
const queued = Atomics.load(inWrite, 0);
assert.ok(queued >= 2 * FRAME * CHANNELS, 'input frames should be queued for the worker, got ' + queued + ' samples');
assert.strictEqual(queued % (FRAME * CHANNELS), 0, 'the worker must only ever see whole frames');

// What the worker receives must be the samples the page produced, in order.
const first = inData[0];
assert.ok(Math.abs(first - 0) < 1e-9, 'the first queued sample should be the first input sample, got ' + first);
// The first quantum was silence, so frame 0 is 128 zeros followed by the start of the ramp, and
// frame 1 begins at ramp sample 960 - 128.
const expectedSecond = (FRAME - quantum) / 48000;
assert.ok(
  Math.abs(inData[FRAME * CHANNELS] - expectedSecond) < 1e-9,
  'the second frame should start where the first ended, got ' + inData[FRAME * CHANNELS]
);

console.log('bridge test passed: frames assembled, lead-in dropped, ' + (queued / (FRAME * CHANNELS)) + ' frames queued');
process.exit(0);
