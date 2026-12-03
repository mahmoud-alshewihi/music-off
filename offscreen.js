/**
 * offscreen.js - the audio document.
 *
 * Builds the graph for the pinned tab:
 *
 *   tab stream -> audio-bridge worklet -> [worker: model + dsp] -> analyser -> gain -> speakers
 *
 * The worklet and the worker share two ring buffers in shared memory, so audio crosses between
 * them without copying through the main thread and without the latency of message passing.
 *
 * Nothing here reports "active" until real samples have come out of the model. The service worker
 * only mutes the tab at that point, so a failure at any step leaves the user with the page's own
 * audio and a visible error instead of silence.
 */

'use strict';

const FRAME = 480;
const CHANNELS = 2;
const RING_FRAMES = 24;                                  // 240 ms of slack
const RING_BYTES = 8 + RING_FRAMES * FRAME * CHANNELS * 4;
const VIZ_HOLD_MS = 2500;
const MODEL_TIMEOUT_MS = 25000;
const PLAY_TIMEOUT_MS = 8000;

let ctx = null;
let stream = null;
let source = null;
let bridge = null;
let analyser = null;
let gain = null;
let worker = null;
let spectrum = null;
let vizTimer = null;
let vizUntil = 0;
let busy = false;

function report(state, extra) {
  chrome.runtime
    .sendMessage(Object.assign({ type: 'MO_STATUS', state: state }, extra || {}))
    .catch(() => {});
}

function waitForWorkerReady(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the model took too long to load')), timeoutMs);
    target.addEventListener('message', function onMessage(event) {
      const msg = event.data || {};
      if (msg.type === 'WORKER_READY') {
        clearTimeout(timer);
        target.removeEventListener('message', onMessage);
        resolve();
      } else if (msg.type === 'WORKER_ERROR') {
        clearTimeout(timer);
        target.removeEventListener('message', onMessage);
        reject(new Error(msg.error || 'the model failed to start'));
      }
    });
  });
}

function waitForPlaying(node, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      node.port.onmessage = null;
      reject(new Error('the audio engine started but produced no sound'));
    }, timeoutMs);
    node.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'BRIDGE_PLAYING') {
        clearTimeout(timer);
        node.port.onmessage = null;
        resolve();
      }
    };
  });
}

async function start(msg) {
  await stop(true);
  if (typeof SharedArrayBuffer !== 'function') {
    throw new Error('this browser does not allow shared memory');
  }

  stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId }
    },
    video: false
  });

  ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  if (ctx.state !== 'running') {
    try { await ctx.resume(); } catch (_) {}
  }
  if (ctx.state !== 'running') {
    await new Promise((r) => setTimeout(r, 300));
    try { await ctx.resume(); } catch (_) {}
  }
  if (ctx.state !== 'running') {
    throw new Error('the browser kept the audio context suspended');
  }

  const inSab = new SharedArrayBuffer(RING_BYTES);
  const outSab = new SharedArrayBuffer(RING_BYTES);

  worker = new Worker(chrome.runtime.getURL('rnnoise-worker.js'), { type: 'module' });
  // A worker that dies after startup would otherwise leave the graph playing silence forever.
  worker.addEventListener('message', (event) => {
    const data = event.data || {};
    if (data.type === 'WORKER_ERROR') {
      report('error', { error: data.error || 'the model worker stopped' });
      stop(true).catch(() => {});
    }
  });
  const workerReady = waitForWorkerReady(worker, MODEL_TIMEOUT_MS);
  worker.postMessage({
    type: 'init',
    inSab: inSab,
    outSab: outSab,
    strength: msg.strength,
    protect: msg.protect
  });
  await workerReady;

  await ctx.audioWorklet.addModule(chrome.runtime.getURL('audio-bridge.js'));

  source = ctx.createMediaStreamSource(stream);
  bridge = new AudioWorkletNode(ctx, 'audio-bridge', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [CHANNELS],
    channelCount: CHANNELS,
    channelCountMode: 'explicit',
    processorOptions: {
      frame: FRAME,
      channels: CHANNELS,
      inSab: inSab,
      outSab: outSab,
      discard: 2 * FRAME * CHANNELS   // the model answers two frames late; drop them at the start
    }
  });
  analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.6;
  gain = ctx.createGain();
  gain.gain.setValueAtTime(0, ctx.currentTime);
  gain.gain.linearRampToValueAtTime(1, ctx.currentTime + 0.15);

  const playing = waitForPlaying(bridge, PLAY_TIMEOUT_MS);
  source.connect(bridge);
  bridge.connect(analyser);
  analyser.connect(gain);
  gain.connect(ctx.destination);
  await playing;

  spectrum = new Uint8Array(analyser.frequencyBinCount);
  vizTimer = setInterval(() => {
    if (Date.now() > vizUntil || !analyser) return;
    analyser.getByteFrequencyData(spectrum);
    chrome.runtime.sendMessage({ type: 'MO_SPECTRUM', data: Array.from(spectrum) }).catch(() => {});
  }, 250);

  report('active');
}

async function stop(immediate) {
  const had = !!(ctx || worker || stream);
  vizTimer && clearInterval(vizTimer);
  vizTimer = null;
  vizUntil = 0;

  if (had && !immediate && gain && ctx && ctx.state === 'running') {
    try {
      gain.gain.cancelScheduledValues(ctx.currentTime);
      gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.08);
      await new Promise((r) => setTimeout(r, 90));
    } catch (_) {}
  }

  try { source && source.disconnect(); } catch (_) {}
  try { bridge && bridge.disconnect(); } catch (_) {}
  try { analyser && analyser.disconnect(); } catch (_) {}
  try { gain && gain.disconnect(); } catch (_) {}
  try { worker && worker.postMessage({ type: 'stop' }); } catch (_) {}
  try { worker && worker.terminate(); } catch (_) {}
  if (stream) stream.getTracks().forEach((track) => { try { track.stop(); } catch (_) {} });
  if (ctx) { try { await ctx.close(); } catch (_) {} }

  ctx = null; stream = null; source = null; bridge = null;
  analyser = null; gain = null; worker = null; spectrum = null;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  switch (msg.type) {
    case 'MO_ENGINE_START':
      if (busy) { sendResponse({ ok: false, error: 'already starting' }); return false; }
      busy = true;
      start(msg)
        .then(() => { busy = false; sendResponse({ ok: true }); })
        .catch((err) => {
          busy = false;
          const text = (err && err.message) || String(err);
          stop(true).catch(() => {});
          report('error', { error: text });
          sendResponse({ ok: false, error: text });
        });
      return true;

    case 'MO_ENGINE_STOP':
      stop(false).then(() => sendResponse({ ok: true }));
      return true;

    case 'MO_ENGINE_STRENGTH':
      if (worker) worker.postMessage({ type: 'strength', value: msg.value });
      sendResponse({ ok: true });
      return false;

    case 'MO_ENGINE_PROTECT':
      if (worker) worker.postMessage({ type: 'protect', value: msg.value });
      sendResponse({ ok: true });
      return false;

    case 'MO_VIZ_WANTED':
      vizUntil = Date.now() + VIZ_HOLD_MS;
      return false;

    default:
      return false;
  }
});
