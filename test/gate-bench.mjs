/**
 * gate-bench.mjs - what the speech gate and the second model pass actually do to music.
 *
 *   node test/gate-bench.mjs /tmp/build/audio/speech.f32 /tmp/build/audio/music.f32
 *
 * Reports, per configuration:
 *   music   - how far music alone is pushed down (negative is quieter)
 *   voice   - SI-SDR of the processed speech against the original speech
 *   leak    - music still audible under speech, measured as the difference between the processed mix
 *             and the processed speech, relative to the processed speech
 */

import fs from 'fs';

globalThis.WorkerGlobalScope = class {};
globalThis.window = globalThis;

const { Rnnoise } = await import(new URL('../vendor/rnnoise.js', import.meta.url).href);
const { FrameChain, CHANNELS } = await import(new URL('../chain.js', import.meta.url).href);
const { FRAME } = await import(new URL('../dsp.js', import.meta.url).href);

const SPEECH = process.argv[2] || '/tmp/build/audio/speech.f32';
const MUSIC = process.argv[3] || '/tmp/build/audio/music.f32';
const DELAY = 2 * FRAME;

const readF32 = (p) => {
  const buf = fs.readFileSync(p);
  const out = new Float32Array(buf.length >> 2);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
};
const rms = (a) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, a.length));
};
const db = (x) => 20 * Math.log10(Math.max(1e-12, x));

const model = await Rnnoise.load();

function run(signal, cfg) {
  const passes = cfg.passes || 1;
  const states = [];
  for (let ch = 0; ch < CHANNELS; ch++) {
    for (let p = 0; p < passes; p++) states.push(model.createDenoiseState());
  }
  const chain = new FrameChain(states, cfg);
  const frames = Math.floor(signal.length / FRAME);
  const out = new Float32Array(frames * FRAME);
  const fin = new Float32Array(FRAME * CHANNELS);
  const fout = new Float32Array(FRAME * CHANNELS);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < FRAME; i++) {
      const v = signal[f * FRAME + i];
      fin[i * CHANNELS] = v;
      fin[i * CHANNELS + 1] = v;
    }
    chain.process(fin, fout);
    for (let i = 0; i < FRAME; i++) out[f * FRAME + i] = fout[i * CHANNELS];
  }
  for (const s of states) s.destroy();
  return out.subarray(2 * FRAME * passes);   // each pass delays by two frames
}

function siSdr(est, ref) {
  const n = Math.min(est.length, ref.length);
  let dot = 0, tt = 0;
  for (let i = 0; i < n; i++) { dot += est[i] * ref[i]; tt += ref[i] * ref[i]; }
  const a = dot / Math.max(1e-12, tt);
  let t = 0, e = 0;
  for (let i = 0; i < n; i++) {
    const s = a * ref[i];
    t += s * s;
    const d = est[i] - s;
    e += d * d;
  }
  return 10 * Math.log10(Math.max(1e-12, t) / Math.max(1e-12, e));
}

const speech = readF32(SPEECH);
const music = readF32(MUSIC);
const LIMIT = Number(process.env.SECONDS || 0) * 48000;
const L = Math.min(speech.length, music.length, LIMIT || Infinity);
const sp = speech.subarray(0, L);
const mu = music.subarray(0, L);
const mixAt = (offsetDb) => {
  const g = 10 ** ((db(rms(sp)) + offsetDb - db(rms(mu))) / 20);
  const m = new Float32Array(L);
  for (let i = 0; i < L; i++) m[i] = sp[i] + g * mu[i];
  return m;
};

const configs = [
  { name: '1 pass, no gate (shipped before)', cfg: { passes: 1, strength: 90, protect: true, gate: false } },
  { name: '1 pass + gate', cfg: { passes: 1, strength: 100, protect: false, gate: true } },
  { name: '2 passes + gate', cfg: { passes: 2, strength: 100, protect: false, gate: true } },
  { name: '2 passes + gate, slow gate', cfg: { passes: 2, strength: 100, protect: false, gate: true, attack: 0.05, release: 0.02 } }
];

const cases = [['mix_0', mixAt(0)], ['mix_+6', mixAt(6)]];
const rows = [];
for (const { name, cfg } of configs) {
  const musicOut = run(mu, cfg);
  const speechOut = run(sp, cfg);
  const row = {
    config: name,
    music: +(db(rms(musicOut)) - db(rms(mu))).toFixed(1),
    voice: +siSdr(speechOut, sp).toFixed(2),
    voiceLevel: +(db(rms(speechOut)) - db(rms(sp))).toFixed(1)
  };
  for (const [label, mix] of cases) {
    const mixOut = run(mix, cfg);
    row[label + '_siSdr'] = +siSdr(mixOut, sp).toFixed(2);
    const n = Math.min(mixOut.length, speechOut.length);
    let res = 0, ref = 0;
    for (let i = 0; i < n; i++) {
      const d = mixOut[i] - speechOut[i];
      res += d * d;
      ref += speechOut[i] * speechOut[i];
    }
    row[label + '_leak'] = +(10 * Math.log10(Math.max(1e-12, res / Math.max(1e-12, ref)))).toFixed(1);
  }
  rows.push(row);
}
console.table(rows);
