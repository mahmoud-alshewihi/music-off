import fs from 'node:fs';
globalThis.window = globalThis; globalThis.self = globalThis;
const { Rnnoise } = await import('../../vendor/rnnoise.js');
const { FrameChain } = await import('../../chain.js');
const frames = JSON.parse(fs.readFileSync('/tmp/build/frames.json', 'utf8'));
const model = await Rnnoise.load();
const states = [model.createDenoiseState(), model.createDenoiseState()];
const chain = new FrameChain(states, { strength: 100, gate: true, protect: false });
const input = new Float32Array(frames.music[0]);
const out = new Float32Array(input.length);
const rms = (a) => Math.sqrt(Array.from(a).reduce((s, v) => s + v * v, 0) / a.length);
const levels = [];
for (let k = 0; k < 6; k++) { chain.process(input, out); levels.push({ rms: rms(out), nan: Array.from(out).some((v) => Number.isNaN(v)), vad: chain.lastVad }); }
console.log(JSON.stringify(levels, null, 1));
