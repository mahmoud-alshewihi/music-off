import fs from 'node:fs';
globalThis.window = globalThis; globalThis.self = globalThis;
const { Rnnoise } = await import('../../vendor/rnnoise.js');
const { FrameChain } = await import('../../chain.js');

function readWav(p) {
  const b = fs.readFileSync(p); let off = 12, data = null;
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
const speechRef = readWav('/tmp/build/clip/speech48.wav');      // 11 s, starts at 4 s in the mix
const model = await Rnnoise.load();
const FRAME = 480;
const SR = 48000;

// SI-SDR of output against the clean speech, inside the speech window, delay compensated.
function sisdr(est, ref, from, to) {
  const e = est.slice(from, to), r = ref.slice(0, to - from);
  let best = -Infinity, bestLag = 0;
  for (let lag = -6; lag <= 12; lag++) {
    let num = 0, den = 0;
    for (let i = 0; i < e.length; i++) { const rv = r[i + lag] || 0; num += e[i] * rv; den += rv * rv; }
    const a = num / (den + 1e-12);
    let s = 0, n = 0;
    for (let i = 0; i < e.length; i++) { const rv = r[i + lag] || 0; const p = a * rv; s += p * p; const d = e[i] - p; n += d * d; }
    const v = 10 * Math.log10((s + 1e-12) / (n + 1e-12));
    if (v > best) { best = v; bestLag = lag; }
  }
  return { sisdr: +best.toFixed(1), lag: bestLag };
}
const rmsDb = (x) => 20 * Math.log10(Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length) + 1e-12);

async function run(label, opts) {
  const states = [model.createDenoiseState(), model.createDenoiseState()];
  const chain = new FrameChain(states, opts);
  if (opts.gateLo != null) chain.gate.lo = opts.gateLo;
  if (opts.gateHi != null) chain.gate.hi = opts.gateHi;
  const out = new Float32Array(mono.length);
  const input = new Float32Array(FRAME * 2), output = new Float32Array(FRAME * 2);
  for (let f = 0; f + FRAME <= mono.length; f += FRAME) {
    for (let i = 0; i < FRAME; i++) { input[i * 2] = mono[f + i]; input[i * 2 + 1] = mono[f + i]; }
    chain.process(input, output);
    for (let i = 0; i < FRAME; i++) out[f + i] = output[i * 2];
  }
  const musicA = +(rmsDb(out.slice(0.5 * SR, 3.5 * SR)) - rmsDb(mono.slice(0.5 * SR, 3.5 * SR))).toFixed(1);
  const musicB = +(rmsDb(out.slice(15 * SR, 18 * SR)) - rmsDb(mono.slice(15 * SR, 18 * SR))).toFixed(1);
  const sp = sisdr(out, speechRef, 5.5 * SR, 13.5 * SR);
  const drySisdr = sisdr(mono, speechRef, 5.5 * SR, 13.5 * SR).sisdr;
  for (const st of states) st.destroy();
  return { label, musicA, musicB, sisdr: sp.sisdr, drySisdr, lag: sp.lag };
}

const variants = [
  ['gate on, s100', { strength: 100, gate: true, protect: false }],
  ['gate on, s100, protect', { strength: 100, gate: true, protect: true }],
  ['gate on, s85', { strength: 85, gate: true, protect: false }],
  ['gate on, s70', { strength: 70, gate: true, protect: false }],
  ['gate on, s60', { strength: 60, gate: true, protect: false }],
  ['gate on, s100, protect, lo.15/hi.45', { strength: 100, gate: true, protect: true, gateLo: 0.15, gateHi: 0.45 }],
  ['gate off, s100', { strength: 100, gate: false, protect: false }]
];
for (const [label, opts] of variants) {
  const r = await run(label, opts);
  console.log(String(r.label).padEnd(38), 'musicA', String(r.musicA).padStart(6), 'musicB', String(r.musicB).padStart(6), 'SI-SDR', String(r.sisdr).padStart(6), '(dry', r.drySisdr + ')');
}
