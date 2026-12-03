/**
 * bench.mjs - runs the shipped signal path (chain.js) headless over real recordings.
 *
 *   node test/bench.mjs /tmp/build/audio/speech.f32 /tmp/build/audio/music.f32
 *
 * Both inputs are mono 48 kHz float32. The model is fed the same way the worker feeds it.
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

function readF32(path) {
  const buf = fs.readFileSync(path);
  const out = new Float32Array(buf.length >> 2);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

const rmsRange = (a, from, to) => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, to - from));
};
const rms = (a) => rmsRange(a, 0, a.length);
const db = (x) => 20 * Math.log10(Math.max(1e-12, x));

const model = await Rnnoise.load();

function runChain(signal, options) {
  options = Object.assign({ gate: false }, options);
  const states = [model.createDenoiseState(), model.createDenoiseState()];
  const chain = new FrameChain(states, options);
  const frames = Math.floor(signal.length / FRAME);
  const out = new Float32Array(frames * FRAME);
  const frameIn = new Float32Array(FRAME * CHANNELS);
  const frameOut = new Float32Array(FRAME * CHANNELS);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < FRAME; i++) {
      const v = signal[f * FRAME + i];
      frameIn[i * CHANNELS] = v;
      frameIn[i * CHANNELS + 1] = v;
    }
    chain.process(frameIn, frameOut);
    for (let i = 0; i < FRAME; i++) out[f * FRAME + i] = frameOut[i * CHANNELS];
  }
  for (const s of states) s.destroy();
  return out.subarray(DELAY);       // drop the model's two-frame lead-in
}

function siSdr(estimate, target) {
  let dot = 0, tt = 0, ee = 0;
  const n = Math.min(estimate.length, target.length);
  for (let i = 0; i < n; i++) { dot += estimate[i] * target[i]; tt += target[i] * target[i]; }
  const scale = dot / Math.max(tt, 1e-12);
  for (let i = 0; i < n; i++) {
    const e = estimate[i] - scale * target[i];
    ee += e * e;
  }
  return 10 * Math.log10(Math.max(1e-12, (scale * scale * tt) / Math.max(ee, 1e-12)));
}

function lostFrames(out, speech, floorDb) {
  let total = 0, lost = 0, worst = 0;
  for (let p = 0; p + FRAME <= speech.length; p += FRAME) {
    const s = rmsRange(speech, p, p + FRAME);
    if (db(s) < -30) continue;                 // frame is effectively silent in the clean recording
    total++;
    const o = rmsRange(out, p, p + FRAME);
    const g = db(o) - db(s);
    if (g < worst) worst = g;
    if (g < floorDb) lost++;
  }
  return { total, lost, worst: worst.toFixed(1) };
}

const speech = readF32(SPEECH);
const music = readF32(MUSIC);
const len = Math.min(speech.length, music.length);
const sp = speech.subarray(0, len);
const mu = music.subarray(0, len);
const speechLevel = rms(sp);
const musicLevel = rms(mu);

console.log('model frame size      ', model.frameSize);
console.log('speech rms            ', db(speechLevel).toFixed(1), 'dBFS');
console.log('music rms             ', db(musicLevel).toFixed(1), 'dBFS');
console.log('');

const configs = [
  { label: 'model only (no guard)  ', strength: 100, protect: false },
  { label: '100% + protect        ', strength: 100, protect: true },
  { label: '90% + protect         ', strength: 90, protect: true },
  { label: '70% + protect         ', strength: 70, protect: true }
];

console.log('music-only attenuation (higher is better):');
for (const cfg of configs) {
  const out = runChain(mu, cfg);
  console.log(' ', cfg.label, db(rms(out) / musicLevel).toFixed(1), 'dB');
}
console.log('');

console.log('speech + music, SI-SDR of the output against the clean speech (higher is better):');
for (const ratio of [-6, 0, 6]) {
  const g = speechLevel / musicLevel * Math.pow(10, ratio / 20);
  const mix = new Float32Array(len);
  for (let i = 0; i < len; i++) mix[i] = sp[i] + mu[i] * g;
  console.log(' music at', (ratio > 0 ? '+' : '') + ratio, 'dB');
  for (const cfg of configs) {
    const out = runChain(mix, cfg);
    const lf = lostFrames(out, sp, -15);
    console.log(
      '  ', cfg.label,
      'SI-SDR', siSdr(out, sp).toFixed(1), 'dB',
      '| frames with the voice pushed >15 dB down:', lf.lost + '/' + lf.total,
      '| worst frame', lf.worst, 'dB'
    );
  }
}
