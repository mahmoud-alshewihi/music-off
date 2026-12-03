// Prove the intelligibility metric before trusting it: identical must be huge, degraded must drop.
import fs from 'node:fs';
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
function sisdr(est, ref) {
  let best = -Infinity;
  for (let lag = -8; lag <= 16; lag++) {
    let num = 0, den = 0;
    for (let i = 0; i < est.length; i++) { const rv = ref[i + lag] || 0; num += est[i] * rv; den += rv * rv; }
    const a = num / (den + 1e-12);
    let s = 0, n = 0;
    for (let i = 0; i < est.length; i++) { const rv = ref[i + lag] || 0; const p = a * rv; s += p * p; const d = est[i] - p; n += d * d; }
    best = Math.max(best, 10 * Math.log10((s + 1e-12) / (n + 1e-12)));
  }
  return +best.toFixed(1);
}
const speech = readWav('/tmp/build/clip/speech48.wav');
const seg = speech.slice(1 * 48000, 9 * 48000);
const ref = speech.slice(1 * 48000, 9 * 48000);
const addNoise = (x, snrDb) => {
  let p = 0; for (const v of x) p += v * v; p /= x.length;
  const noiseP = p / Math.pow(10, snrDb / 10);
  return x.map((v) => v + (Math.random() * 2 - 1) * Math.sqrt(noiseP * 3));
};
console.log('identical        ', sisdr(seg, ref));
console.log('scaled x0.3      ', sisdr(seg.map((v) => v * 0.3), ref));
console.log('noise 20 dB SNR  ', sisdr(addNoise(seg, 20), ref));
console.log('noise 5 dB SNR   ', sisdr(addNoise(seg, 5), ref));
console.log('noise -5 dB SNR  ', sisdr(addNoise(seg, -5), ref));
console.log('reversed         ', sisdr(Array.from(seg).reverse(), ref));
