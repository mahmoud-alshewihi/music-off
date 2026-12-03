/**
 * Runs the shipped engine.js (the same file the extension loads) in Node and measures it on the
 * three speech-over-music clips. This is the parity check against the Python reference: same model,
 * same frame size, same output delay queue.
 */
import { readFileSync } from 'node:fs';
import { FastEnhancer, loadShared, FRAME, CHANNELS } from '../../engine.js';

const SR = 48000;

function readWav(path) {
  const buf = readFileSync(path);
  let pos = 12, fmt = null, data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') fmt = { channels: buf.readUInt16LE(body + 2), bits: buf.readUInt16LE(body + 14) };
    if (id === 'data') { data = buf.subarray(body, body + size); break; }
    pos = body + size + (size % 2);
  }
  const n = data.length / 2 / fmt.channels;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let c = 0; c < fmt.channels; c++) acc += data.readInt16LE((i * fmt.channels + c) * 2) / 32768;
    out[i] = acc / fmt.channels;
  }
  return out;
}

const db = (x) => 20 * Math.log10(Math.max(1e-12, Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length)));

function sisdr(est, ref) {
  let best = -1e9;
  for (let lag = -2048; lag <= 2048; lag++) {
    const start = Math.max(0, lag);
    const len = Math.min(est.length - start, ref.length);
    if (len < ref.length * 0.9) continue;
    let dot = 0, rr = 0;
    for (let i = 0; i < len; i++) { dot += est[start + i] * ref[i]; rr += ref[i] * ref[i]; }
    const a = dot / Math.max(1e-12, rr);
    let t2 = 0, e2 = 0;
    for (let i = 0; i < len; i++) { const t = a * ref[i]; const e = est[start + i] - t; t2 += t * t; e2 += e * e; }
    best = Math.max(best, 10 * Math.log10(Math.max(1e-12, t2) / Math.max(1e-12, e2)));
  }
  return Math.round(best * 10) / 10;
}

async function run(engine, mono) {
  const frames = Math.floor(mono.length / FRAME);
  const out = new Float32Array(frames * FRAME);
  const interleaved = new Float32Array(FRAME * CHANNELS);
  const produced = new Float32Array(FRAME * CHANNELS);
  const t0 = Date.now();
  for (let k = 0; k < frames; k++) {
    for (let i = 0; i < FRAME; i++) { interleaved[i * CHANNELS] = mono[k * FRAME + i]; interleaved[i * CHANNELS + 1] = mono[k * FRAME + i]; }
    await engine.process(interleaved, produced);
    for (let i = 0; i < FRAME; i++) out[k * FRAME + i] = produced[i * CHANNELS];
  }
  const dt = (Date.now() - t0) / 1000;
  return { out, rtf: Math.round((dt / (frames * FRAME / SR)) * 1000) / 1000 };
}

const speech = readWav('/tmp/build/clip/speech48.wav');
const music = readWav('/tmp/build/clip/music_real.wav');
const shared = await loadShared(new Uint8Array(readFileSync(new URL('../../models/fastenhancer_s.onnx', import.meta.url))));
console.log('model loaded');

for (const snr of [11, 5, 1]) {
  const m = music.map((v) => v * 0.5);
  const g = Math.pow(10, (db(m) + snr - db(speech)) / 20);
  const mix = Float32Array.from(m);
  for (let i = 0; i < speech.length; i++) mix[4 * SR + i] += speech[i] * g;
  const ref = new Float32Array(mix.length);
  for (let i = 0; i < speech.length; i++) ref[4 * SR + i] = speech[i] * g;

  const { out, rtf } = await run(shared.fork(), mix);
  const seg = (a, from, to) => a.subarray(Math.floor(from * SR), Math.floor(to * SR));
  const musicA = Math.round((db(seg(out, 0.5, 3.5)) - db(seg(mix, 0.5, 3.5))) * 10) / 10;
  const musicB = Math.round((db(seg(out, 15, 18)) - db(seg(mix, 15, 18))) * 10) / 10;
  console.log(JSON.stringify({ snr, si_sdr: sisdr(out, ref), dry_si_sdr: sisdr(mix, ref), music_0_5_3_5: musicA, music_15_18: musicB, rtf }));
}
