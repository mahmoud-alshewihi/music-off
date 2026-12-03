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

import { FastEnhancer, loadShared, FRAME, CHANNELS, DELAY_SAMPLES, BATCH_FRAMES } from './engine.js';

const RING_FRAMES = 24;                                  // 240 ms of slack
const RING_BYTES = 8 + RING_FRAMES * FRAME * CHANNELS * 4;
const VIZ_HOLD_MS = 2500;
const MODEL_TIMEOUT_MS = 25000;
const PLAY_TIMEOUT_MS = 8000;

const sessions = new Map();   // tabId -> graph
// The in-page route: the page taps its own media and sends frames here, because a page's CSP will
// not let the model run inside it. One model instance and one chain per tab.
const pageStreams = new Map();
// How much of the model's output reaches the page; the rest is the page's own audio for the same
// frame. Full strength removes the most music and also removes singing, because the model treats
// anything that is not speech as noise. Half keeps the voice and halves the music.
let pageMix = 0.5;
let lastSettings = null;   // what the settings message said, for the test harness
let lastStrengthSeen = null;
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

    const worker = new Worker(chrome.runtime.getURL('engine-worker.js'), { type: 'module' });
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
        discard: FRAME * CHANNELS   // the model answers one frame late; drop that frame at the start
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

/**
 * The page route: frames arrive from the content script and go back processed. One stream per tab,
 * each with its own model state; frames are serialised per tab because the model's caches are
 * order-dependent and a second frame must not overtake the first.
 */
function pageStreamFor(tabId) {
  let st = pageStreams.get(tabId);
  if (!st) {
    st = { tail: Promise.resolve(), frames: 0, backlog: 0, error: '', mix: null, mixes: [] };
    st.ready = loadShared().then((shared) => { st.engine = shared.fork(); });
    st.ready.catch((err) => { st.error = (err && err.message) || String(err); });
    pageStreams.set(tabId, st);
  }
  return st;
}

function toFloat32(value) {
  if (value instanceof Float32Array) return value;
  if (Array.isArray(value)) return value.length ? new Float32Array(value) : null;
  if (value && typeof value === 'object') {
    const values = Object.values(value);
    return values.length ? new Float32Array(values) : null;
  }
  return null;
}

/**
 * Blend the model's output with the untouched input for the same frame. They are the same frame, so
 * the blend is sample-aligned; nothing here introduces a delay between the two.
 */
function blend(proc, dry, mix) {
  if (mix >= 0.999) return proc;
  const wet = mix;
  const orig = 1 - mix;
  for (let i = 0; i < proc.length; i++) proc[i] = wet * proc[i] + orig * dry[i];
  return proc;
}

function dropPageStream(tabId) {
  pageStreams.delete(tabId);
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

// ── The page's own port, handed straight to this document ──────────────────
// Frames used to travel page -> service worker -> here, one round trip per batch through a worker
// that has nothing to do with the audio. The service worker now only introduces the two ends: the
// page connects to it, it hands that port to this document, and audio stops going through it.

let enginePort = null;
const peerPorts = new Map();

function connectEnginePort() {
  if (enginePort) return enginePort;
  try {
    enginePort = chrome.runtime.connect({ name: 'mo-engine' });
    enginePort.onMessage.addListener((msg) => {
      if (msg && msg.type === 'peer' && msg.port) attachPeer(msg.port, msg.tabId, msg.key);
    });
    enginePort.onDisconnect.addListener(() => { enginePort = null; });
    enginePort.postMessage({ type: 'ready' });
  } catch (_) {
    enginePort = null;
  }
  return enginePort;
}

function attachPeer(peer, tabId, key) {
  const id = key != null ? key : (tabId == null ? 0 : tabId);
  peerPorts.set(id, peer);
  peer.onmessage = (event) => onPeerMessage(event.data, peer, id);
  if (peer.start) peer.start();
  try { peer.postMessage({ type: 'hello' }); } catch (_) {}
  // Tell the service worker the port really arrived, so it can stop forwarding frames itself.
  try { if (enginePort) enginePort.postMessage({ type: 'peer-ready', tabId: tabId, key: id }); } catch (_) {}
}

const pathCounts = { peer: 0, worker: 0 };

function setMixFrom(value) {
  lastStrengthSeen = typeof value === 'number' ? value : String(value);
  if (typeof value === 'number' && isFinite(value)) {
    pageMix = Math.max(0, Math.min(1, value / 100));
  }
}

function onPeerMessage(msg, peer, key) {
  if (!msg || !msg.type) return;
  if (msg.type !== 'frame') return;
  // The strength rides on every batch: a settings message that arrives before the engine document
  // is ready would otherwise be dropped, and the first frames would run at the wrong strength.
  setMixFrom(msg.strength);
  const input = toFloat32(msg.frame);
  const frameSamples = FRAME * CHANNELS;
  if (!input || input.length === 0 || input.length % frameSamples !== 0) {
    try { peer.postMessage({ type: 'error', error: 'bad frame: ' + (input ? input.length : 'none') }); } catch (_) {}
    return;
  }
  const count = input.length / frameSamples;
  const st = pageStreamFor(tabId);
  st.backlog += count;
  st.tail = st.tail
    .then(async () => {
      await st.ready;
      const out = new Float32Array(input.length);
      const one = new Float32Array(frameSamples);
      pathCounts.peer += count;
      for (let b = 0; b < count; b++) {
        const slice = input.subarray(b * frameSamples, (b + 1) * frameSamples);
        await st.engine.process(slice, one);
        blend(one, slice, pageMix);
        out.set(one, b * frameSamples);
      }
      st.frames += count;
      peer.postMessage({ type: 'frame', frame: out }, [out.buffer]);
    })
    .catch((err) => {
      st.error = (err && err.message) || String(err);
      try { peer.postMessage({ type: 'error', error: st.error }); } catch (_) {}
    })
    .finally(() => { st.backlog -= count; });
}

connectEnginePort();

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
      setMixFrom(msg.strength != null ? msg.strength : msg.settings && msg.settings.strength);
      const input = toFloat32(msg.frame);
      const frameSamples = FRAME * CHANNELS;
      if (!input || input.length === 0 || input.length % frameSamples !== 0) {
        sendResponse({ ok: false, error: 'bad frame: ' + (input ? input.length : 'none') });
        return false;
      }
      const count = input.length / frameSamples;
      const st = pageStreamFor(msg.key != null ? msg.key : msg.tabId);
      st.mix = pageMix;
      if (!st.mixes.includes(pageMix)) st.mixes.push(pageMix);
      st.backlog += count;
      st.tail = st.tail
        .then(async () => {
          await st.ready;
          const out = new Float32Array(input.length);
          const one = new Float32Array(frameSamples);
          pathCounts.worker += count;
          for (let b = 0; b < count; b++) {
            const slice = input.subarray(b * frameSamples, (b + 1) * frameSamples);
            await st.engine.process(slice, one);
            blend(one, slice, pageMix);
            out.set(one, b * frameSamples);
          }
          st.frames += count;
          sendResponse({ ok: true, frame: out });
        })
        .catch((err) => {
          st.error = (err && err.message) || String(err);
          try { sendResponse({ ok: false, error: st.error }); } catch (_) {}
        })
        .finally(() => { st.backlog -= count; });
      return true;
    }

    case 'MO_ENGINE_WARM':
      // Load the model before the first frame arrives. Starting on the first frame leaves the first
      // one to two seconds of a video unprocessed, which is audible as the music coming back.
      loadShared()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
      return true;

    case 'MO_ENGINE_PAGE_SETTINGS': {
      lastSettings = msg.settings || null;
      const st = msg.settings && msg.settings.strength;
      if (typeof st === 'number') pageMix = Math.max(0, Math.min(1, st / 100));
      sendResponse({ ok: true, mix: pageMix });
      return false;
    }

    case 'MO_ENGINE_PAGE_STOP':
      dropPageStream(msg.key != null ? msg.key : msg.tabId);
      sendResponse({ ok: true });
      return false;

    case 'MO_ENGINE_RELEASE':
      releaseStream(msg.streamId).then(sendResponse);
      return true;

    case 'MO_ENGINE_MIX_QUERY':
      // What the engine actually used, per tab: the knob has to be visible, not inferred from a
      // level difference.
      sendResponse({
        ok: true,
        pageMix: pageMix,
        lastSettings: lastSettings,
        lastStrengthSeen: lastStrengthSeen,
        tabs: Array.from(pageStreams.entries()).map(([id, st]) => ({
          tabId: id,
          frames: st.frames,
          mix: st.mix,
          mixes: st.mixes
        }))
      });
      return false;

    case 'MO_ENGINE_STOP_ALL':
      stopAll(false).then(() => sendResponse({ ok: true }));
      return true;

    case 'MO_ENGINE_STRENGTH':
      if (typeof msg.value === 'number') pageMix = Math.max(0, Math.min(1, msg.value / 100));
      for (const s of sessions.values()) s.worker.postMessage({ type: 'strength', value: msg.value });
      sendResponse({ ok: true, mix: pageMix });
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
