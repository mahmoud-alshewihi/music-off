import * as ort from 'onnxruntime-web';
ort.env.wasm.wasmPaths = '/tmp/build/music-off/node_modules/onnxruntime-web/dist/';
ort.env.wasm.numThreads = 1;
const t0 = Date.now();
const sess = await ort.InferenceSession.create('/tmp/fe/fastenhancer_s.onnx', { executionProviders: ['wasm'] });
console.log('session created in', Date.now() - t0, 'ms');
const names = sess.inputNames, outs = sess.outputNames;
console.log('inputs', names.join(','), '| outputs', outs.join(','));
const meta = sess.inputMetadata || [];
const caches = {};
for (let i = 0; i < names.length; i++) {
  const n = names[i];
  if (!n.startsWith('cache_in')) continue;
  const dims = i <= 2 ? [1, 512] : [1, 48, 48];
  const size = dims.reduce((a, b) => a * (b > 0 ? b : 1), 1);
  caches[n] = new ort.Tensor('float32', new Float32Array(size), dims);
}
console.log('cache dims', Object.entries(caches).map(([k, v]) => k + ':' + v.dims.join('x')).join(' '));
const nFrames = 220;
const t1 = Date.now();
let c = caches;
for (let k = 0; k < nFrames; k++) {
  const feed = { wav_in: new ort.Tensor('float32', new Float32Array(512), [1, 512]), ...c };
  const res = await sess.run(feed);
  c = {};
  for (const name of outs) if (name.startsWith('cache_out')) c['cache_in_' + name.slice(10)] = res[name];
}
const ms = Date.now() - t1;
console.log('frames', nFrames, 'total ms', ms, 'ms/frame', (ms / nFrames).toFixed(2), 'RTF', ((ms / nFrames) / (512 / 48000) / 1000).toFixed(3));
// steady-state timing: skip the first 20 frames (wasm warmup, arena growth)
let mark = 0;
{
  let c2 = caches; const N = 200; let n = 0;
  const tA = Date.now();
  for (let k = 0; k < N; k++) {
    const feed = { wav_in: new ort.Tensor('float32', new Float32Array(512), [1, 512]), ...c2 };
    const res = await sess.run(feed);
    c2 = {};
    for (const name of outs) if (name.startsWith('cache_out')) c2['cache_in_' + name.slice(10)] = res[name];
    if (k === 19) mark = Date.now();
  }
  const total = Date.now() - tA;
  const steady = Date.now() - mark;
  console.log('steady 180 frames ms', steady, 'ms/frame', (steady / 180).toFixed(2), 'RTF', ((steady / 180) / (512 / 48000) / 1000).toFixed(3), '(total for 200 incl warmup', total, 'ms)');
}
