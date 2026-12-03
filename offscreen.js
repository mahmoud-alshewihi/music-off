/**
 * offscreen.js - the audio document.
 *
 * One shared AudioContext, one graph per captured tab:
 *
 *   tab stream -> audio-bridge worklet -> [worker: model + dsp] -> analyser -> gain -> speakers
 *
 * The worklet and the worker share two ring buffers in shared memory, so audio crosses between them
 * without copying through the main thread and without the latency of message passing.
 *
 * A tab is only reported as playing once real samples have come out of the model. The service worker
 * mutes a tab at that point and not before, so a failure at any step leaves the page audible with a
 * visible error instead of leaving the user in silence.
 */

'use strict';

import { Rnnoise } from './vendor/rnnoise.js';
import { FrameChain } from './chain.js';

const FRAME = 480;
const CHANNELS = 2;
const RING_FRAMES = 24;                                  // 240 ms of slack
const RING_BYTES = 8 + RING_FRAMES * FRAME * CHANNELS * 4;
const VIZ_HOLD_MS = 2500;
const MODEL_TIMEOUT_MS = 25000;
const PLAY_TIMEOUT_MS = 8000;

const sessions = new Map();   // tabId -> graph
// The in-page route: the page taps its own media and sends frames here, because a page's CSP will
// not let the model run inside it. One model instance and one chain per tab.
const pageChains = new Map();
let pageModel = null;
let pageModelLoading = null;
let ctx = null;
let workletLoaded = false;
let vizUntil = 0;
let vizTimer = null;
const busy = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function report(state, extra) {
  chrome.runtime
    .sendMessage(Object.assign({ type: 'MO_STATUS', state: state, count: sessions.size }, extra || {}))
    .catch(() => {});
}

async function ensureContext() {
  if (!ctx) ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  if (ctx.state !== 'running') {
    try { await ctx.resume(); } catch (_) {}
  }
  if (ctx.state !== 'running') {
    await sleep(300);
    try { await ctx.resume(); } catch (_) {}
  }
  if (ctx.state !== 'running') throw new Error('the browser kept the audio context suspended');
  if (!workletLoaded) {
    await ctx.audioWorklet.addModule(chrome.runtime.getURL('audio-bridge.js'));
    workletLoaded = true;
  }
  return ctx;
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

async function startTab(msg) {
  const tabId = msg.tabId;
  if (busy.has(tabId)) throw new Error('already starting');
  busy.add(tabId);
  try {
    await stopTab(tabId, true);
    if (typeof SharedArrayBuffer !== 'function') {
      throw new Error('this browser does not allow shared memory');
    }
    const audio = await ensureContext();

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId } },
      video: false
    });

    const inSab = new SharedArrayBuffer(RING_BYTES);
    const outSab = new SharedArrayBuffer(RING_BYTES);

    const worker = new Worker(chrome.runtime.getURL('rnnoise-worker.js'), { type: 'module' });
    worker.addEventListener('message', (event) => {
      const data = event.data || {};
      if (data.type === 'WORKER_ERROR') {
        report('error', { tabId: tabId, error: data.error || 'the model worker stopped' });
        stopTab(tabId, true).catch(() => {});
      }
    });
    const ready = waitForWorkerReady(worker, MODEL_TIMEOUT_MS);
    worker.postMessage({
      type: 'init',
      inSab: inSab,
      outSab: outSab,
      strength: msg.strength,
      protect: msg.protect
    });
    await ready;

    const source = audio.createMediaStreamSource(stream);
    const bridge = new AudioWorkletNode(audio, 'audio-bridge', {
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
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0, audio.currentTime);
    gain.gain.linearRampToValueAtTime(1, audio.currentTime + 0.15);

    const playing = waitForPlaying(bridge, PLAY_TIMEOUT_MS);
    source.connect(bridge);
    bridge.connect(analyser);
    analyser.connect(gain);
    gain.connect(audio.destination);
    await playing;

    sessions.set(tabId, { stream, source, bridge, analyser, gain, worker });
    report('active', { tabId: tabId });
  } finally {
    busy.delete(tabId);
  }
}

async function stopTab(tabId, immediate) {
  const s = sessions.get(tabId);
  if (!s) return;
  sessions.delete(tabId);

  if (!immediate && s.gain && ctx && ctx.state === 'running') {
    try {
      s.gain.gain.cancelScheduledValues(ctx.currentTime);
      s.gain.gain.setValueAtTime(s.gain.gain.value, ctx.currentTime);
      s.gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.08);
      await sleep(90);
    } catch (_) {}
  }

  try { s.source.disconnect(); } catch (_) {}
  try { s.bridge.disconnect(); } catch (_) {}
  try { s.analyser.disconnect(); } catch (_) {}
  try { s.gain.disconnect(); } catch (_) {}
  try { s.worker.postMessage({ type: 'stop' }); } catch (_) {}
  try { s.worker.terminate(); } catch (_) {}
  s.stream.getTracks().forEach((track) => { try { track.stop(); } catch (_) {} });
}

/**
 * A stream id that was handed out but never consumed keeps the tab marked as shared and blocks the
 * next capture with "Cannot capture a tab with an active stream". Consuming it and stopping it
 * immediately gives the tab its state back.
 */
async function releaseStream(streamId) {
  if (!streamId) return { ok: true, released: false };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false
    });
    stream.getTracks().forEach((track) => { try { track.stop(); } catch (_) {} });
    return { ok: true, released: true };
  } catch (err) {
    return { ok: false, released: false, error: (err && err.message) || String(err) };
  }
}

async function pageChainFor(tabId, settings) {
  if (!pageModel) {
    if (!pageModelLoading) pageModelLoading = Rnnoise.load();
    pageModel = await pageModelLoading;
  }
  let rec = pageChains.get(tabId);
  if (!rec) {
    const states = [pageModel.createDenoiseState(), pageModel.createDenoiseState()];
    rec = {
      chain: new FrameChain(states, {
        strength: settings && settings.strength != null ? settings.strength : 100,
        protect: settings ? !!settings.protect : false,
        gate: !settings || settings.gate !== false
      })
    };
    pageChains.set(tabId, rec);
  }
  return rec;
}

function dropPageChain(tabId) {
  const rec = pageChains.get(tabId);
  if (!rec) return;
  pageChains.delete(tabId);
  try { for (const st of rec.chain.states) st.destroy(); } catch (_) {}
}

async function stopAll(immediate) {
  await Promise.all(Array.from(sessions.keys()).map((id) => stopTab(id, immediate)));
  if (vizTimer) clearInterval(vizTimer);
  vizTimer = null;
  vizUntil = 0;
  if (immediate && ctx) {
    try { await ctx.close(); } catch (_) {}
    ctx = null;
    workletLoaded = false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  switch (msg.type) {
    case 'MO_ENGINE_START':
      startTab(msg)
        .then(() => sendResponse({ ok: true, count: sessions.size }))
        .catch((err) => {
          const text = (err && err.message) || String(err);
          stopTab(msg.tabId, true).catch(() => {});
          report('error', { tabId: msg.tabId, error: text });
          sendResponse({ ok: false, error: text });
        });
      return true;

    case 'MO_ENGINE_STOP_TAB':
      stopTab(msg.tabId, false).then(() => sendResponse({ ok: true, count: sessions.size }));
      return true;

    case 'MO_ENGINE_PAGE_FRAME': {
      const frame = msg.frame;
      pageChainFor(msg.tabId, msg.settings)
        .then((rec) => {
          const input = frame instanceof Float32Array ? frame : new Float32Array(frame);
          const out = new Float32Array(input.length);
          rec.chain.process(input, out);
          sendResponse({ ok: true, frame: out });
        })
        .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
      return true;
    }

    case 'MO_ENGINE_PAGE_SETTINGS': {
      const rec = pageChains.get(msg.tabId);
      if (rec && msg.settings) {
        if (msg.settings.strength != null) rec.chain.setStrength(msg.settings.strength);
        if (msg.settings.protect != null) rec.chain.setProtect(msg.settings.protect);
        if (msg.settings.gate != null) rec.chain.setGate(msg.settings.gate);
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'MO_ENGINE_PAGE_STOP':
      dropPageChain(msg.tabId);
      sendResponse({ ok: true });
      return false;

    case 'MO_ENGINE_RELEASE':
      releaseStream(msg.streamId).then(sendResponse);
      return true;

    case 'MO_ENGINE_STOP_ALL':
      stopAll(false).then(() => sendResponse({ ok: true }));
      return true;

    case 'MO_ENGINE_STRENGTH':
      for (const s of sessions.values()) s.worker.postMessage({ type: 'strength', value: msg.value });
      sendResponse({ ok: true });
      return false;

    case 'MO_ENGINE_GATE':
      for (const s of sessions.values()) s.worker.postMessage({ type: 'gate', value: msg.value });
      sendResponse({ ok: true });
      return false;

    case 'MO_ENGINE_PROTECT':
      for (const s of sessions.values()) s.worker.postMessage({ type: 'protect', value: msg.value });
      sendResponse({ ok: true });
      return false;

    case 'MO_VIZ_WANTED':
      vizUntil = Date.now() + VIZ_HOLD_MS;
      startViz();
      return false;

    default:
      return false;
  }
});

function startViz() {
  if (vizTimer) return;
  vizTimer = setInterval(() => {
    if (Date.now() > vizUntil || !sessions.size) return;
    const s = sessions.values().next().value;
    if (!s) return;
    const spectrum = new Uint8Array(s.analyser.frequencyBinCount);
    s.analyser.getByteFrequencyData(spectrum);
    chrome.runtime.sendMessage({ type: 'MO_SPECTRUM', data: Array.from(spectrum) }).catch(() => {});
  }, 250);
}
