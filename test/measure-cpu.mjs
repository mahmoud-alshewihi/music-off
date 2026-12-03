/**
 * measure-cpu.mjs - what the model costs per second of audio.
 *
 *   node test/measure-cpu.mjs /tmp/build/audio/music.f32
 *
 * RTF is processor time divided by audio time: 0.01 means one core can handle 100 streams.
 */

import fs from 'fs';

globalThis.WorkerGlobalScope = class {};
globalThis.window = globalThis;

const { Rnnoise } = await import(new URL('../vendor/rnnoise.js', import.meta.url).href);
const { FrameChain, CHANNELS } = await import(new URL('../chain.js', import.meta.url).href);
const { FRAME } = await import(new URL('../dsp.js', import.meta.url).href);

const buf = fs.readFileSync(process.argv[2]);
const sig = new Float32Array(buf.length >> 2);

const loadStart = process.hrtime.bigint();
const model = await Rnnoise.load();
const loadMs = Number(process.hrtime.bigint() - loadStart) / 1e6;

const states = [model.createDenoiseState(), model.createDenoiseState()];
const chain = new FrameChain(states, { strength: 90, protect: true });
const frames = Math.floor(sig.length / FRAME);
const fin = new Float32Array(FRAME * CHANNELS);
const fout = new Float32Array(FRAME * CHANNELS);

const t0 = process.hrtime.bigint();
for (let f = 0; f < frames; f++) {
  for (let i = 0; i < FRAME; i++) {
    const v = sig[f * FRAME + i];
    fin[i * CHANNELS] = v;
    fin[i * CHANNELS + 1] = v;
  }
  chain.process(fin, fout);
}
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
const audioSec = (frames * FRAME) / 48000;
const mem = process.memoryUsage();

console.log(JSON.stringify({
  model: 'rnnoise',
  audio_sec: +audioSec.toFixed(2),
  cpu_ms: Math.round(ms),
  rtf: +(ms / 1000 / audioSec).toFixed(4),
  pct_of_one_core: +(ms / 10 / audioSec).toFixed(1),
  model_load_ms: Math.round(loadMs),
  rss_mb: +(mem.rss / 1048576).toFixed(1),
  heap_mb: +(mem.heapUsed / 1048576).toFixed(1)
}, null, 2));
