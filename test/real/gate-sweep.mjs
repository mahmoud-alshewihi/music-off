import fs from 'node:fs';
globalThis.window = globalThis; globalThis.self = globalThis;
const { Rnnoise } = await import('../../vendor/rnnoise.js');
const { FrameChain } = await import('../../chain.js');

function readWav(p) {
  const b = fs.readFileSync(p);
  let off = 12, data = null;
  while (off < b.length - 8) {
    const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4);
    if (id === 'data') { data = b.subarray(off + 8, off + 8 + size); break; }
    off += 8 + size + (size % 2);
  }
  const n = Math.floor(data.length / 2), pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = data.readInt16LE(i * 2);
  return Float32Array.from(pcm, (v) => v / 32768);
}
const mono = readWav('/tmp/build/clip/mix.wav');
const model = await Rnnoise.load();
const FRAME = 480;
const segs = { musicA: [0.5, 3.5], speech: [5.5, 13.5], musicB: [15, 18] };
const rmsDb = (x) => 20 * Math.log10(Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length) + 1e-12);
const drySeg = Object.fromEntries(Object.entries(segs).map(([k, [a, b]]) => [k, rmsDb(mono.slice(a * 48000, b * 48000))]));

async function run(label, opts) {
  const states = [model.createDenoiseState(), model.createDenoiseState()];
  const chain = new FrameChain(states, opts);
  if (opts.gateLo != null) chain.gate.lo = opts.gateLo;
  if (opts.gateHi != null) chain.gate.hi = opts.gateHi;
  if (opts.attack != null) chain.gate.attack = opts.attack;
  if (opts.release != null) chain.gate.release = opts.release;
  const out = new Float32Array(mono.length);
  const input = new Float32Array(FRAME * 2), output = new Float32Array(FRAME * 2);
  for (let f = 0; f + FRAME <= mono.length; f += FRAME) {
    for (let i = 0; i < FRAME; i++) { input[i * 2] = mono[f + i]; input[i * 2 + 1] = mono[f + i]; }
    chain.process(input, output);
    for (let i = 0; i < FRAME; i++) out[f + i] = output[i * 2];
  }
  const res = {};
  for (const [k, [a, b]] of Object.entries(segs)) {
    res[k] = +(rmsDb(out.slice(a * 48000, b * 48000)) - drySeg[k]).toFixed(1);
  }
  for (const st of states) st.destroy();
  return { label, ...res };
}

const variants = [
  ['gate on, s100', { strength: 100, gate: true, protect: false }],
  ['gate on, s100, protect', { strength: 100, gate: true, protect: true }],
  ['gate on, s85, protect', { strength: 85, gate: true, protect: true }],
  ['gate on, s70, protect', { strength: 70, gate: true, protect: true }],
  ['gate on, s85, protect, lo.15/hi.45', { strength: 85, gate: true, protect: true, gateLo: 0.15, gateHi: 0.45 }],
  ['gate on, s85, protect, lo.2/hi.5 slow release', { strength: 85, gate: true, protect: true, gateLo: 0.2, gateHi: 0.5, release: 0.03 }],
  ['gate off, s100', { strength: 100, gate: false, protect: false }],
  ['gate off, s85, protect', { strength: 85, gate: false, protect: true }]
];
const rows = [];
for (const [label, opts] of variants) rows.push(await run(label, opts));
console.log('dry levels:', Object.fromEntries(Object.entries(drySeg).map(([k, v]) => [k, +v.toFixed(1)])));
console.log('change vs dry (dB), lower is more removed:');
for (const r of rows) console.log(String(r.label).padEnd(44), 'musicA', String(r.musicA).padStart(6), ' speech', String(r.speech).padStart(6), ' musicB', String(r.musicB).padStart(6));
