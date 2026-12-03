import fs from 'node:fs';
globalThis.window = globalThis;
globalThis.self = globalThis;
const { Rnnoise } = await import('../../vendor/rnnoise.js');
const { FrameChain } = await import('../../chain.js');

function readWav(p) {
  const b = fs.readFileSync(p);
  let off = 12, fmt = null, data = null;
  while (off < b.length - 8) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { ch: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    if (id === 'data') { data = b.subarray(off + 8, off + 8 + size); break; }
    off += 8 + size + (size % 2);
  }
  const n = Math.floor(data.length / 2);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = data.readInt16LE(i * 2);
  return { fmt, pcm };
}

const { fmt, pcm } = readWav('/tmp/build/clip/mix.wav');
const mono = Float32Array.from(pcm, (v) => v / 32768);
const model = await Rnnoise.load();
const states = [model.createDenoiseState(), model.createDenoiseState()];
const chain = new FrameChain(states, { strength: 100, gate: true, protect: false });
const FRAME = 480;
const outMono = new Float32Array(mono.length);
const input = new Float32Array(FRAME * 2);
const output = new Float32Array(FRAME * 2);
for (let f = 0; f + FRAME <= mono.length; f += FRAME) {
  for (let i = 0; i < FRAME; i++) { input[i * 2] = mono[f + i]; input[i * 2 + 1] = mono[f + i]; }
  chain.process(input, output);
  for (let i = 0; i < FRAME; i++) outMono[f + i] = output[i * 2];
}
const seg = (a, b) => {
  const s = outMono.slice(Math.floor(a * 48000), Math.floor(b * 48000));
  const d = mono.slice(Math.floor(a * 48000), Math.floor(b * 48000));
  const rms = (x) => 20 * Math.log10(Math.sqrt(x.reduce((t, v) => t + v * v, 0) / x.length) + 1e-12);
  return { dry: +rms(d).toFixed(1), wet: +rms(s).toFixed(1), drop: +(rms(s) - rms(d)).toFixed(1) };
};
console.log(JSON.stringify({ music: seg(0.5, 3.5), speech: seg(5.5, 13.5), music2: seg(15, 18) }, null, 2));
