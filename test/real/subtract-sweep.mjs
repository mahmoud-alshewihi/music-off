// Spectral subtraction against the model's own removed signal: music is what dry has and wet lost.
import fs from 'node:fs';
globalThis.window = globalThis; globalThis.self = globalThis;
const { Rnnoise } = await import('../../vendor/rnnoise.js');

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
const SR = 48000, FRAME = 480, N = 1024;
const mix = readWav('/tmp/build/clip/mix.wav');
const speech = readWav('/tmp/build/clip/speech48.wav');
const model = await Rnnoise.load();
const rmsDb = (x) => 20 * Math.log10(Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length) + 1e-12);

// iterative radix-2 FFT
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}
function ifft(re, im) {
  fft(im, re);
  for (let i = 0; i < re.length; i++) { re[i] /= re.length; im[i] /= re.length; }
}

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

async function run(label, { alpha = 1.5, floor = 0.02, passes = 1 } = {}) {
  const states = [];
  for (let i = 0; i < 2 * passes; i++) states.push(model.createDenoiseState());
  const out = new Float32Array(mix.length);
  const hist = []; for (let i = 0; i < 2 * passes + 1; i++) hist.push(new Float32Array(FRAME));
  let idx = 0;
  const reD = new Float64Array(N), imD = new Float64Array(N), reW = new Float64Array(N), imW = new Float64Array(N);
  const win = new Float64Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  for (let f = 0; f + FRAME <= mix.length; f += FRAME) {
    const slot = idx % hist.length;
    for (let i = 0; i < FRAME; i++) hist[slot][i] = mix[f + i];
    const aligned = hist[(idx - 2 * passes + hist.length) % hist.length];
    idx++;
    const scratch = new Float32Array(FRAME);
    for (let i = 0; i < FRAME; i++) scratch[i] = mix[f + i] * 32768;
    for (let p = 0; p < passes; p++) states[p].processFrame(scratch);
    for (let i = 0; i < N; i++) {
      const d = i < FRAME ? aligned[i] * win[i] : 0;
      const w = i < FRAME ? (scratch[i] / 32768) * win[i] : 0;
      reD[i] = d; imD[i] = 0; reW[i] = w; imW[i] = 0;
    }
    fft(reD, imD);
    for (let i = 0; i < N; i++) {
      const hz = (i <= N / 2 ? i : N - i) * SR / N;
      let g = 1;
      if (hz < 250) g = 0.12 + 0.88 * Math.max(0, (hz - 100) / 150);
      else if (hz > 3600) g = Math.max(0.1, 1 - (hz - 3600) / 4000);
      reD[i] *= g; imD[i] *= g;
    }
    ifft(reD, imD);
    for (let i = 0; i < FRAME; i++) out[f + i] = reD[i];
  }
  const musicA = +(rmsDb(out.slice(0.5 * SR, 3.5 * SR)) - rmsDb(mix.slice(0.5 * SR, 3.5 * SR))).toFixed(1);
  const musicB = +(rmsDb(out.slice(15 * SR, 18 * SR)) - rmsDb(mix.slice(15 * SR, 18 * SR))).toFixed(1);
  const s = sisdr(out, speech, 4 * SR, 0, 10 * SR);
  for (const st of states) st.destroy();
  console.log(String(label).padEnd(30), 'musicA', String(musicA).padStart(6), 'musicB', String(musicB).padStart(6), 'SI-SDR', String(s).padStart(6), ' dry 1.1');
}
await run('voice band 250-3600 only', {});
