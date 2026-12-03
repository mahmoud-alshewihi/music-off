/**
 * bundle-test.mjs - the shipped worker bundle really runs, with no imports to resolve.
 *
 *   node test/bundle-test.mjs
 *
 * The content script builds its worker from a blob copy of page-worker-bundle.js when a page refuses
 * the extension URL, so the bundle must be self-contained: model, chain and handler in one scope.
 */

import assert from 'assert';
import fs from 'fs';

globalThis.WorkerGlobalScope = class {};
globalThis.window = globalThis;

const posted = [];
globalThis.self = {
  onmessage: null,
  postMessage: (msg) => posted.push(msg)
};

const code = fs.readFileSync(new URL('../page-worker-bundle.js', import.meta.url), 'utf8');
assert.ok(!/^\s*import\s/m.test(code), 'the bundle must not contain import statements');
assert.ok(!/^\s*export\s/m.test(code), 'the bundle must not contain export statements');

// Evaluating the bundle as a module registers self.onmessage.
await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
assert.strictEqual(typeof globalThis.self.onmessage, 'function', 'the bundle registers a message handler');

await self.onmessage({ data: { type: 'init', strength: 100, protect: false, gate: false } });
assert.ok(posted.some((m) => m.type === 'ready'), 'the bundled model must report ready: ' + JSON.stringify(posted.slice(0, 3)));

const frame = new Float32Array(480 * 2);
for (let i = 0; i < 480; i++) {
  const v = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.2;
  frame[i * 2] = v;
  frame[i * 2 + 1] = v;
}

async function feed(count) {
  let last = null;
  for (let i = 0; i < count; i++) {
    posted.length = 0;
    await self.onmessage({ data: { type: 'frame', frame } });
    last = posted.find((m) => m.type === 'frame');
  }
  return last;
}
const rmsOf = (a) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return Math.sqrt(s / a.length);
};

const open = await feed(6);
assert.ok(open && open.frame.length === frame.length, 'the bundle must return a frame of the same length');
assert.ok(rmsOf(open.frame) > 0.001, 'with the gate off the frame must carry audio');

// The gate itself is measured on real recordings in test/gate-bench.mjs; a synthetic tone is not a
// fair test of a speech detector. Here it only has to accept the setting and keep returning frames.
await self.onmessage({ data: { type: 'init', strength: 100, protect: false, gate: true } });
const gated = await feed(4);
assert.ok(gated && gated.frame.length === frame.length, 'the gate setting must not break the frame path');

console.log('bundle test passed: self-contained worker loads the model and returns processed frames');
