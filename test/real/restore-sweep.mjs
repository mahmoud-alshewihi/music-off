// Can we give the voice back without giving the music back? Dry audio is mixed back only while the
// gate says speech is present.
import fs from 'node:fs';
globalThis.window = globalThis; globalThis.self = globalThis;
const { Rnnoise } = await import('../../vendor/rnnoise.js');
const { SpeechGate, BlendGuard, FRAME } = await import('../../dsp.js');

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
const SR = 48000;
const mix = readWav('/tmp/build/clip/mix.wav');
const speech = readWav('/tmp/build/clip/speech48.wav');
const model = await Rnnoise.load();
const rmsDb = (x) => 20 * Math.log10(Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length) + 1e-12);

function sisdr(est, ref, from, refFrom, len) {
  const e = est.slice(from, from + len), r = ref.slice(refFrom, refFrom + len);
  let best = -Infinity;
  for (let lag = -8; lag <= 16; lag++) {
    let num = 0, den = 0;
    for (let i = 0; i < e.length; i++) { const rv = r[i + lag] || 0; num += e[i] * rv; den += rv * rv; }
    const a = num / (den + 1e-12);
    let s = 0, n = 0;
    for (let i = 0; i < e.length; i++) { const rv = r[i + lag] || 0; const p = a * rv; s += p * p; const d = e[i] - p; n += d * d; }
    best = Math.max(best, 10 * Math.log10((s + 1e-12) / (n + 1e-12)));
  }
  return +best.toFixed(1);
}

async function run(label, { restore = 0, strength = 100, gateLo = 0.3, gateHi = 0.6, passes = 1 }) {
  const states = [];
  for (let i = 0; i < 2 * passes; i++) states.push(model.createDenoiseState());
  const gate = new SpeechGate({ gate: true });
  gate.lo = gateLo; gate.hi = gateHi;
  const guard = new BlendGuard({ strength, protect: false });
  const out = new Float32Array(mix.length);
  const scratch = new Float32Array(FRAME);
  const wet = new Float32Array(FRAME), dry = new Float32Array(FRAME);
  const history = []; for (let i = 0; i < 2 * passes + 1; i++) history.push(new Float32Array(FRAME));
  let idx = 0;
  for (let f = 0; f + FRAME <= mix.length; f += FRAME) {
    const slot = idx % history.length;
    for (let i = 0; i < FRAME; i++) history[slot][i] = mix[f + i];
    const aligned = history[(idx - 2 * passes + history.length) % history.length];
    idx++;
    let vad = 0;
    for (let i = 0; i < FRAME; i++) scratch[i] = mix[f + i] * 32768;
    for (let p = 0; p < passes; p++) vad = states[p].processFrame(scratch);
    for (let i = 0; i < FRAME; i++) { wet[i] = scratch[i] / 32768; dry[i] = aligned[i]; }
    guard.process(dry, wet);
    const g = gate.step(vad);
    // dry carries the voice while the gate says speech; the model's output covers the rest.
    for (let i = 0; i < FRAME; i++) out[f + i] = dry[i] * g + wet[i] * (1 - g * restore);
  }
  const musicA = +(rmsDb(out.slice(0.5 * SR, 3.5 * SR)) - rmsDb(mix.slice(0.5 * SR, 3.5 * SR))).toFixed(1);
  const musicB = +(rmsDb(out.slice(15 * SR, 18 * SR)) - rmsDb(mix.slice(15 * SR, 18 * SR))).toFixed(1);
  const s = sisdr(out, speech, 4 * SR, 0, 10 * SR);
  const dryS = sisdr(mix, speech, 4 * SR, 0, 10 * SR);
  for (const st of states) st.destroy();
  console.log(String(label).padEnd(34), 'musicA', String(musicA).padStart(6), 'musicB', String(musicB).padStart(6), 'SI-SDR', String(s).padStart(6), ' dry', String(dryS).padStart(6));
  return { musicA, musicB, s };
}

await run('dry-carries-voice (restore 1)', { restore: 1 });
await run('dry-carries-voice (restore 0.9)', { restore: 0.9 });
await run('dry-carries-voice (restore 0.7)', { restore: 0.7 });
await run('dry-carries-voice, gate .2/.45', { restore: 1, gateLo: 0.2, gateHi: 0.45 });
await run('dry-carries-voice, gate .15/.35', { restore: 1, gateLo: 0.15, gateHi: 0.35 });
