// STFT separation on validated ground: dry carries the voice, the model's removed signal is the
// music estimate. Reconstruction is proven lossless before any number is trusted.
import fs from 'node:fs';
globalThis.window = globalThis; globalThis.self = globalThis;
const { Rnnoise } = await import('../../vendor/rnnoise.js');

const SR = 48000, FRAME = 480, HOP = 256, WIN = 512;   // power-of-two FFT, 50% overlap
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
const speech = readWav('/tmp/build/clip/speech48.wav');
const music = readWav('/tmp/build/clip/music_real.wav');
const rmsDb = (x) => 20 * Math.log10(Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length) + 1e-12);

// three mixes: speech 11 dB, 5 dB and 1 dB above the music
const musicRms = Math.sqrt(music.reduce((s, v) => s + v * v, 0) / music.length);
const speechRms = Math.sqrt(speech.reduce((s, v) => s + v * v, 0) / speech.length);
const len = Math.floor(19 * SR);
function makeMix(snrDb) {
  const m = new Float32Array(len), s = new Float32Array(len);
  for (let i = 0; i < len; i++) m[i] = (music[i] || 0) * 0.5;
  const target = Math.sqrt(Math.pow(10, snrDb / 10)) * musicRms * 0.5;
  const g = target / speechRms;
  for (let i = 0; i < speech.length && 4 * SR + i < len; i++) s[4 * SR + i] = speech[i] * g;
  const mix = new Float32Array(len);
  for (let i = 0; i < len; i++) mix[i] = m[i] + s[i];
  return { mix, music: m, speechTrack: s, snr: snrDb };
}
const clips = [makeMix(11), makeMix(5), makeMix(1)];

// ---- FFT -------------------------------------------------------------------
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len2 = 2; len2 <= n; len2 <<= 1) {
    const ang = -2 * Math.PI / len2, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len2) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len2 / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len2 / 2] * cr - im[i + k + len2 / 2] * ci;
        const vi = re[i + k + len2 / 2] * ci + im[i + k + len2 / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len2 / 2] = ur - vr; im[i + k + len2 / 2] = ui - vi;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}
function ifft(re, im) {
  const n = re.length;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fft(re, im);
  for (let i = 0; i < n; i++) { re[i] /= n; im[i] = -im[i] / n; }
}
const hann = new Float64Array(WIN);
for (let i = 0; i < WIN; i++) hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / WIN);

// STFT with 50% overlap, gain applied per bin, overlap-add synthesis.
function stftProcess(x, gainFn) {
  // pad both ends so every sample gets full window overlap
  const pad = WIN;
  const xp = new Float32Array(x.length + 2 * pad);
  xp.set(x, pad);
  const out = new Float32Array(xp.length + WIN);
  const norm = new Float32Array(xp.length + WIN);
  const re = new Float64Array(WIN), im = new Float64Array(WIN);
  for (let p = 0; p + WIN <= xp.length; p += HOP) {
    for (let i = 0; i < WIN; i++) { re[i] = xp[p + i] * hann[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < WIN; k++) {
      const g = gainFn ? gainFn(k, p) : 1;
      re[k] *= g; im[k] *= g;
    }
    ifft(re, im);
    for (let i = 0; i < WIN; i++) {
      out[p + i] += re[i] * hann[i];
      norm[p + i] += hann[i] * hann[i];
    }
  }
  const res = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) { const j = i + pad; res[i] = norm[j] > 1e-9 ? out[j] / norm[j] : 0; }
  return res;
}
const clip0 = clips[2].mix;
const recon = stftProcess(clip0, null);
let diff = 0, sig = 0;
for (let i = 0; i < clip0.length; i++) { const d = recon[i] - clip0[i]; diff += d * d; sig += clip0[i] * clip0[i]; }
console.log('STFT reconstruction error:', (10 * Math.log10((diff + 1e-20) / (sig + 1e-20))).toFixed(1), 'dB');

function sisdr(est, ref) {
  let best = -Infinity;
  for (let lag = -16; lag <= 32; lag++) {
    let num = 0, den = 0;
    for (let i = 0; i < est.length; i++) { const rv = ref[i + lag] || 0; num += est[i] * rv; den += rv * rv; }
    const a = num / (den + 1e-12);
    let s = 0, n = 0;
    for (let i = 0; i < est.length; i++) { const rv = ref[i + lag] || 0; const p = a * rv; s += p * p; const d = est[i] - p; n += d * d; }
    best = Math.max(best, 10 * Math.log10((s + 1e-12) / (n + 1e-12)));
  }
  return +best.toFixed(1);
}

const model = await Rnnoise.load();
function modelWet(x) {
  const states = [model.createDenoiseState(), model.createDenoiseState()];
  const wet = new Float32Array(x.length);
  const scratch = new Float32Array(FRAME);
  for (let f = 0; f + FRAME <= x.length; f += FRAME) {
    for (let i = 0; i < FRAME; i++) scratch[i] = x[f + i] * 32768;
    states[0].processFrame(scratch);
    for (let i = 0; i < FRAME; i++) wet[f + i] = scratch[i] / 32768;
  }
  for (const st of states) st.destroy();
  return wet;
}

const variants = [
  ['model only (current)', null],
  ['sub alpha 1.0 floor 0.02', { alpha: 1.0, floor: 0.02 }],
  ['sub alpha 2.0 floor 0.05', { alpha: 2.0, floor: 0.05 }],
  ['sub alpha 2.0 floor 0.15', { alpha: 2.0, floor: 0.15 }],
  ['sub alpha 3.0 floor 0.25', { alpha: 3.0, floor: 0.25 }],
  ['sub alpha 2.0 floor 0.35', { alpha: 2.0, floor: 0.35 }]
];
const table = [];
for (const clip of clips) {
  const wet = modelWet(clip.mix);
  const wetRe = new Float64Array(WIN), wetIm = new Float64Array(WIN);
  const dryRe = new Float64Array(WIN), dryIm = new Float64Array(WIN);
  const magAt = (arr, re2, im2, p) => {
    for (let i = 0; i < WIN; i++) { re2[i] = (arr[p + i] || 0) * hann[i]; im2[i] = 0; }
    fft(re2, im2);
    const m = new Float64Array(WIN);
    for (let k = 0; k < WIN; k++) m[k] = Math.hypot(re2[k], im2[k]);
    return m;
  };
  for (const [label, cfg] of variants) {
    let out;
    if (!cfg) out = wet;
    else {
      const magCache = new Map();
      out = stftProcess(clip.mix, (k, p) => {
        if (!magCache.has(p)) {
          const mD = magAt(clip.mix, dryRe, dryIm, p);
          // the model answers two frames late: align its frame to this analysis position
          const q = Math.min(clip.mix.length - WIN, p + 2 * FRAME);
          const mW = magAt(wet, wetRe, wetIm, q);
          magCache.set(p, { mD, mW });
        }
        const { mD, mW } = magCache.get(p);
        const musicEst = Math.max(0, mD[k] - mW[k]);
        const keep = Math.max(mD[k] - cfg.alpha * musicEst, cfg.floor * mD[k]);
        return mD[k] > 1e-9 ? keep / mD[k] : 0;
      });
    }
    const musicSegs = [[0.5 * SR, 3.5 * SR], [15 * SR, 18 * SR]];
    const atten = musicSegs.map(([a, b]) => {
      const o = out.slice(a, b), d = clip.mix.slice(a, b);
      return +(rmsDb(o) - rmsDb(d)).toFixed(1);
    });
    const estSpeech = out.slice(4 * SR + 2 * FRAME, 14 * SR + 2 * FRAME);
    const refSpeech = clip.speechTrack.slice(4 * SR, 14 * SR);
    const s = sisdr(estSpeech, refSpeech);
    const dryS = sisdr(clip.mix.slice(4 * SR, 14 * SR), refSpeech);
    table.push({ snr: clip.snr, label, musicA: atten[0], musicB: atten[1], sisdr: s, dryS });
  }
}
console.log('snr  variant                        musicA  musicB  SI-SDR   dry');
for (const r of table) console.log(String(r.snr).padStart(3), ' ', r.label.padEnd(28), String(r.musicA).padStart(6), String(r.musicB).padStart(7), String(r.sisdr).padStart(7), String(r.dryS).padStart(6));
