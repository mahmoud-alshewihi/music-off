/**
 * content.js - runs on every web page.
 *
 * While the extension is on, this takes the audio of the page's own media elements, runs it through
 * the model in a worker, and plays the cleaned result. Nothing is captured at the tab level, so
 * Chrome shows no sharing indicator, and it works on every tab without being invoked on each one.
 *
 * Safety rules, because a mistake here silences the video:
 *  - the graph is only built on a page that actually has media, and media is only taken over once
 *    the page's audio context is running;
 *  - the element's audio always has a path to the speakers: either bypassed (untouched) or
 *    processed, and the worklet falls back to the page's own audio when the model has nothing ready;
 *  - media that would be silenced by WebAudio (cross-origin without CORS) is left alone.
 *
 * The audio context starts suspended on pages Chrome has not seen a gesture on. Rather than give up,
 * this keeps trying to resume on every gesture and on every media play event, so a page that is
 * already playing sound starts processing as soon as the browser allows audio at all.
 */

(function () {
  'use strict';

  if (window.__musicOff) { window.__musicOffInstances = (window.__musicOffInstances || 1) + 1; return; }
  window.__musicOff = true;
  window.__musicOffInstances = 1;

  const T0 = performance.now();
  const now = () => Math.round(performance.now() - T0);
  const FRAME = 512;   // the separator's frame size: 10.67 ms at 48 kHz
  const BATCH = 2;     // frames per message: one round trip per two frames, not one per frame
  const CHANNELS = 2;

  let enabled = false;
  let settings = { strength: 50, protect: false, gate: true };
  let ctx = null;
  let mixer = null;
  let bypass = null;
  let outGain = null;
  let bridge = null;
  let port = null;
  let workerReady = false;
  let playing = false;
  let scanning = false;
  let resuming = false;
  let okCount = 0;
  const attached = new Map();
  const tapped = new Set();

  // Everything the popup needs to say what is really happening, instead of guessing.
  const diag = {
    media: 0,
    attached: 0,
    ctx: 'none',
    rate: 0,
    worklet: 'none',
    worker: 'none',
    frames: 0,
    skippedCors: 0,
    skippedPageOwned: 0,
    tapped: 0,
    played: 0,
    sent: 0,
    statsMsgs: 0,
    pings: 0,
    pongs: 0,
    received: 0,
    underruns: 0,
    queued: 0,
    userActive: null,
    resumeTries: 0,
    error: ''
  };

  function log() {
    try { console.debug.apply(console, ['[MusicOff]'].concat(Array.from(arguments))); } catch (_) {}
  }

  const errText = (err) => (err && err.message) || String(err || '');

  /** A frame that has been through extension messaging is a plain object, not a Float32Array. */
  function toFloat32(value) {
    if (value instanceof Float32Array) return value;
    if (Array.isArray(value)) return value.length ? new Float32Array(value) : null;
    if (value && typeof value === 'object') {
      const values = Object.values(value);
      return values.length ? new Float32Array(values) : null;
    }
    return null;
  }

  function setRouting(processed) {
    if (!bypass || !outGain || !ctx) return;
    const now = ctx.currentTime;
    // Only take the page's own audio away once processed frames are actually playing: the worklet
    // buffers for a moment before it starts, and during that moment the page must stay audible.
    const on = processed && workerReady && playing;
    try {
      outGain.gain.setTargetAtTime(on ? 1 : 0, now, 0.01);
      bypass.gain.setTargetAtTime(on ? 0 : 1, now, 0.01);
    } catch (_) {}
    for (const el of tapped) {
      // A tapped element must stay silent or its own audio plays over ours, but only once the model
      // is producing sound: a failure has to leave the page audible.
      try { el.muted = on; } catch (_) {}
    }
  }

  /**
   * The model runs in the extension's offscreen document, not here: a page's CSP refuses a worker
   * built from an extension URL or a blob on exactly the sites this has to work on. Frames go over a
   * port through the service worker and come back processed.
   */
  function connectPort() {
    if (port) return port;
    try {
      port = chrome.runtime.connect({ name: 'mo-page' });
    } catch (err) {
      diag.error = 'port: ' + errText(err);
      return null;
    }
    port.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'hello') {
        // The service worker has handed this port to the offscreen document: frames now go straight
        // there instead of through the worker.
        diag.direct = 'open';
        return;
      }
      if (msg.type === 'frame' && bridge && msg.frame) {
        diag.frames++;
        if (!diag.tFirstRecv) diag.tFirstRecv = now();
        workerReady = true;
        // Extension messaging turns a typed array into a plain object, so the samples have to be
        // rebuilt here. Posting the object itself hands the worklet nothing to play.
        const frame = toFloat32(msg.frame);
        if (frame) {
          bridge.port.postMessage({ type: 'frame', frame: frame }, [frame.buffer]);
        } else {
          diag.badFrames = (diag.badFrames || 0) + 1;
        }
      } else if (msg.type === 'error') {
        diag.error = 'engine: ' + (msg.error || '');
      }
    });
    port.onDisconnect.addListener(() => { port = null; workerReady = false; });
    port.postMessage({ type: 'init', settings: settings });
    diag.worker = 'offscreen';
    return port;
  }

  function sendSettings() {
    if (!port) return;
    try { port.postMessage({ type: 'settings', settings: settings }); } catch (_) {}
  }

  /** Ask the browser to let the context run. Rejections are normal before the page has a gesture. */
  async function tryResume() {
    if (!ctx) return false;
    diag.ctx = ctx.state;
    if (ctx.state === 'running') return true;
    if (resuming) return false;
    resuming = true;
    try {
      await ctx.resume();
    } catch (err) {
      diag.error = 'resume: ' + errText(err);
    }
    resuming = false;
    diag.ctx = ctx.state;
    return ctx.state === 'running';
  }

  /**
   * Load the worklet. A strict page CSP can refuse the extension URL, so a blob copy of the same
   * file is the second attempt.
   */
  async function addWorklet() {
    const url = chrome.runtime.getURL('page-bridge.js');
    try {
      await ctx.audioWorklet.addModule(url);
      diag.worklet = 'extension';
    if (!diag.tWorklet) diag.tWorklet = now();
      return true;
    } catch (err) {
      diag.worklet = 'extension-refused: ' + errText(err);
    }
    try {
      const res = await fetch(url);
      const code = await res.text();
      const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);
      diag.worklet = 'blob';
      return true;
    } catch (err) {
      diag.worklet = 'failed: ' + errText(err);
      diag.error = diag.worklet;
      return false;
    }
  }

  async function ensureGraph() {
    if (ctx) return true;
    try {
      ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    } catch (_) {
      try {
        ctx = new AudioContext();
      } catch (err) {
        diag.error = 'context: ' + errText(err);
        return false;
      }
    }
    diag.rate = ctx.sampleRate;
    if (!diag.tCtx) diag.tCtx = now();
    diag.ctx = ctx.state;
    ctx.addEventListener('statechange', () => { diag.ctx = ctx.state; });

    // Ask for sound immediately, while this still runs inside whatever event started us: Chrome only
    // lets a context start from a gesture, and that chance is gone once we await anything.
    diag.resumeTries++;
    const resumed = ctx.resume().catch((err) => { diag.error = 'resume: ' + errText(err); });

    if (!(await addWorklet())) return false;
    await resumed;

    mixer = ctx.createGain();
    bypass = ctx.createGain();
    outGain = ctx.createGain();
    bridge = new AudioWorkletNode(ctx, 'page-bridge', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [CHANNELS],
      channelCount: CHANNELS,
      channelCountMode: 'explicit',
      processorOptions: { frame: FRAME, channels: CHANNELS, batch: BATCH }
    });

    mixer.connect(bridge);
    bridge.connect(outGain);
    outGain.connect(ctx.destination);
    mixer.connect(bypass);
    bypass.connect(ctx.destination);
    setRouting(false);

    bridge.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'frame' && port) {
        try {
          // Frames come back from the engine through extension messaging, which does not keep a
          // typed array intact. Rebuild one here so the worklet gets real samples, and hand the
          // buffer over instead of copying it.
          let frame = null;
          if (msg.frame instanceof Float32Array) {
            frame = msg.frame;
            port.postMessage({ type: 'frame', frame: frame, strength: settings.strength });
          } else if (msg.frame && typeof msg.frame === 'object') {
            const values = Object.values(msg.frame);
            if (!values.length) { diag.emptyFrames = (diag.emptyFrames || 0) + 1; }
            frame = new Float32Array(values);
            port.postMessage({ type: 'frame', frame: frame, strength: settings.strength }, [frame.buffer]);
          } else {
            diag.badFrames = (diag.badFrames || 0) + 1;
          }
          diag.sent++;
          if (!diag.tFirstSent) diag.tFirstSent = now();
        } catch (err) {
          diag.error = 'toWorklet: ' + errText(err);
        }
      } else if (msg.type === 'pong') {
        diag.pongs++;
      } else if (msg.type === 'stats') {
        diag.statsMsgs++;
        diag.played = msg.played || 0;
        diag.received = msg.received || 0;
        diag.underruns = msg.underruns || 0;
        diag.quanta = msg.quanta || 0;
        diag.primed = !!msg.primed;
        diag.queued = msg.queued || 0;
        diag.lastMsg = msg.lastMsg || null;
        diag.outRms = msg.outRms || 0;
        diag.inRms = msg.inRms || 0;
        // Take the page's own audio away once the engine has produced about a third of a second of
        // frames. It cannot be gated on the output level: a working separator returns near silence
        // for music with no voice over it, which is exactly the case at the start of a video.
        if (!playing && diag.played > 30) {
          playing = true;
          if (!diag.tRouted) diag.tRouted = now();
          // Align before handing over: drop the buffered frames so the processed stream starts at
          // the point the page is at, not 130 ms behind it.
          try { bridge.port.postMessage({ type: 'align' }); } catch (_) {}
          setRouting(true);
        }
        // The guard in the other direction: if the page is making sound and the engine keeps
        // returning exact silence, it is not working and the page gets its own audio back.
        if (playing && diag.inRms > 0.01 && diag.outRms < 1e-6) {
          diag.silentFrames = (diag.silentFrames || 0) + 1;
          if (diag.silentFrames > 240) { playing = false; setRouting(false); }
        } else {
          diag.silentFrames = 0;
        }
      }
    };

    connectPort();
    setInterval(() => { try { diag.pings++; bridge.port.postMessage({ type: 'ping' }); } catch (err) { diag.error = 'ping: ' + errText(err); } }, 2000);
    return true;
  }

  /** WebAudio silences media it cannot read: cross-origin without CORS. Leave those alone. */
  function attachable(el) {
    if (!el) { diag.skipNoEl = (diag.skipNoEl || 0) + 1; return false; }
    if (attached.has(el)) { diag.skipAttached = (diag.skipAttached || 0) + 1; return false; }
    const src = el.currentSrc || el.src || '';
    // Some players never set src or currentSrc: they hand the element a MediaStream through
    // srcObject and feed it from JavaScript. Facebook's reels do exactly that, and treating them as
    // "no source" meant the extension sat there doing nothing on the site he cares about.
    if (!src) {
      // A MediaStream can be tapped directly. A MediaSourceHandle (MSE fed from a worker, which is
      // what Facebook uses) cannot, but createMediaElementSource works on the element all the same,
      // so anything with a srcObject or with media loaded is worth taking over.
      if (isStream(el.srcObject)) return true;
      if (el.srcObject || el.readyState >= 1) return true;
      diag.skipNoSrc = (diag.skipNoSrc || 0) + 1;
      return false;
    }
    if (/^(blob:|data:|mediastream:|chrome-extension:)/i.test(src)) return true;
    try {
      const url = new URL(src, location.href);
      if (url.origin === location.origin) return true;
      if (el.crossOrigin) return true;
      diag.skippedCors++;
      return false;
    } catch (_) {
      return false;
    }
  }

  /**
   * A content script runs in an isolated world, and `instanceof` does not cross worlds: a MediaStream
   * made by the page is not an instance of this world's MediaStream constructor. Duck-type it.
   */
  function isStream(value) {
    if (!value || typeof value !== 'object') return false;
    if (typeof MediaStream !== 'undefined' && value instanceof MediaStream) return true;
    if (Object.prototype.toString.call(value) === '[object MediaStream]') return true;
    return typeof value.getAudioTracks === 'function' && typeof value.getTracks === 'function';
  }

  function attach(el) {
    if (!ctx) { diag.skipNoCtx = (diag.skipNoCtx || 0) + 1; return; }
    if (!mixer) { diag.skipNoMixer = (diag.skipNoMixer || 0) + 1; return; }
    if (!attachable(el)) return;
    diag.attachCalls = (diag.attachCalls || 0) + 1;
    diag.elInfo = { src: String(el.currentSrc || el.src || '').slice(-24), paused: !!el.paused, muted: !!el.muted, vol: el.volume };
    if (isStream(el.srcObject)) {
      // The element is fed by a MediaStream. Tapping the stream directly is the only way in, and the
      // element has to be muted once our processed audio is playing or it plays the original on top.
      try {
        const tap = ctx.createMediaStreamSource(el.srcObject);
        tap.connect(mixer);
        attached.set(el, tap);
        tapped.add(el);
        okCount++;
        diag.tapped++;
        diag.attachedStream = (diag.attachedStream || 0) + 1;
        log('tapped srcObject stream');
        return;
      } catch (err) {
        diag.attachError = 'srcObject: ' + errText(err);
        return;
      }
    }
    try {
      const source = ctx.createMediaElementSource(el);
      source.connect(mixer);
      attached.set(el, source);
      okCount++;
      log('attached', el.tagName);
    } catch (err) {
      // The page already routes this element through its own WebAudio. Tapping its output with
      // captureStream still works, and the element is muted once processed audio flows, so the page
      // does not play the original on top of ours.
      try {
        const stream = el.captureStream ? el.captureStream() : (el.mozCaptureStream ? el.mozCaptureStream() : null);
        if (!stream) throw err;
        const tap = ctx.createMediaStreamSource(stream);
        tap.connect(mixer);
        attached.set(el, tap);
        tapped.add(el);
        okCount++;
        diag.tapped++;
        log('tapped page-owned element');
      } catch (err2) {
        attached.set(el, null);
        diag.attachError = errText(err) + ' | fallback: ' + errText(err2);
        diag.skippedPageOwned++;
        log('could not take over element', errText(err2));
      }
    }
  }

  function scan() {
    diag.scans = (diag.scans || 0) + 1;
    if (!ctx) { diag.scanNoCtx = (diag.scanNoCtx || 0) + 1; return; }
    const els = document.querySelectorAll('video, audio');
    diag.media = els.length;
    diag.seen = (diag.seen || 0) + els.length;
    diag.elState = Array.from(els).slice(0, 3).map((el) => ({
      src: String(el.currentSrc || el.src || '').slice(0, 40),
      ready: el.readyState,
      paused: !!el.paused,
      muted: !!el.muted,
      connected: el.isConnected,
      crossOrigin: el.crossOrigin || null
    }));
    for (const el of els) attach(el);
    for (const [el, source] of attached) {
      if (!el.isConnected) {
        try { source && source.disconnect(); } catch (_) {}
        if (tapped.has(el)) { try { el.muted = false; } catch (_) {} tapped.delete(el); }
        attached.delete(el);
        if (source) okCount--;
      }
    }
    diag.attached = okCount;
  }

  async function start() {
    if (scanning) return;
    diag.media = document.querySelectorAll('video, audio').length;
    // Nothing to do on a page with no media: no context, no model, no memory used.
    if (!diag.media) return;
    scanning = true;
    try {
      if (!(await ensureGraph())) return;
      // Taking a media element into a suspended context would silence it, so wait for running.
      if (!(await tryResume())) return;
      scan();
      setRouting(workerReady);
    } finally {
      scanning = false;
    }
  }

  function stop() {
    workerReady = false;
    playing = false;
    setRouting(false);
  }

  function applyState() {
    if (enabled) start();
    else stop();
  }

  // ---- Events that can unlock the audio context ----------------------------

  const unlock = () => {
    if (!enabled) return;
    // Try to start the context in this task first: after an await the gesture is gone.
    if (ctx && ctx.state === 'suspended') { diag.resumeTries++; ctx.resume().catch(() => {}); }
    if (!ctx || ctx.state !== 'running') { start(); return; }
    if (!workerReady) connectPort();
    scan();
  };
  // Autoplay policy: the context can only start once the page has seen a gesture. Media that is
  // already playing means the page has had one, so play events are the main trigger.
  document.addEventListener('play', unlock, true);
  document.addEventListener('playing', unlock, true);
  // A media element that has only just got its metadata is the earliest point the graph can be
  // built, and building it then is what keeps the first seconds of a video from playing unprocessed.
  document.addEventListener('loadstart', unlock, true);
  document.addEventListener('loadedmetadata', unlock, true);
  document.addEventListener('canplay', unlock, true);
  document.addEventListener('pointerdown', unlock, true);
  document.addEventListener('keydown', unlock, true);
  document.addEventListener('click', unlock, true);
  document.addEventListener('touchstart', unlock, true);
  document.addEventListener('volumechange', unlock, true);
  document.addEventListener('mouseup', unlock, true);
  document.addEventListener('pointerup', unlock, true);
  document.addEventListener('scroll', unlock, true);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) unlock(); });

  // New media can appear at any time (single page apps, infinite feeds).
  try {
    const observer = new MutationObserver(() => { if (enabled) { if (ctx) scan(); else start(); } });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
  } catch (_) {}

  // Look often while the page is starting and less often once it is up: the wait before the first
  // scan is dead time where the page is still playing its own unprocessed audio.
  const startedAt = Date.now();
  const tick = () => {
    if (enabled) {
      if (!ctx) start();
      else if (ctx.state !== 'running') tryResume();
      else scan();
    }
    setTimeout(tick, Date.now() - startedAt < 12000 ? 250 : 1500);
  };
  setTimeout(tick, 100);

  // ---- Settings and state --------------------------------------------------

  chrome.storage.local.get(['mo_enabled', 'mo_strength', 'mo_protect', 'mo_gate'], (stored) => {
    if (typeof stored.mo_strength === 'number') settings.strength = stored.mo_strength;
    if (typeof stored.mo_protect === 'boolean') settings.protect = stored.mo_protect;
    if (typeof stored.mo_gate === 'boolean') settings.gate = stored.mo_gate;
    enabled = !!stored.mo_enabled;
    diag.strength = settings.strength;
    sendSettings();
    applyState();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.mo_enabled) {
      enabled = !!changes.mo_enabled.newValue;
      applyState();
    }
    if (changes.mo_strength) { settings.strength = changes.mo_strength.newValue; sendSettings(); }
    if (changes.mo_protect) { settings.protect = !!changes.mo_protect.newValue; sendSettings(); }
    if (changes.mo_gate) { settings.gate = !!changes.mo_gate.newValue; sendSettings(); }
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (msg.type === 'MO_PAGE_QUERY') {
      scan();
      sendResponse({
        media: diag.media,
        attached: diag.attached,
        ctx: ctx ? ctx.state : 'none',
        rate: ctx ? ctx.sampleRate : 0,
        worklet: diag.worklet,
        worker: diag.worker,
        strength: settings.strength,
        direct: diag.direct || 'none',
        frames: diag.frames,
        played: diag.played,
        received: diag.received,
        sent: diag.sent,
        statsMsgs: diag.statsMsgs,
        pings: diag.pings,
        pongs: diag.pongs,
        badFrames: diag.badFrames || 0,
        emptyFrames: diag.emptyFrames || 0,
        lastMsg: diag.lastMsg,
        underruns: diag.underruns,
        quanta: diag.quanta || 0,
        primed: !!diag.primed,
        timings: { ctx: diag.tCtx || 0, worklet: diag.tWorklet || 0, firstSent: diag.tFirstSent || 0, firstRecv: diag.tFirstRecv || 0, routed: diag.tRouted || 0 },
        direct: diag.direct || 'none',
        attach: {
          scans: diag.scans || 0, seen: diag.seen || 0,
          skipNoCtx: diag.skipNoCtx || 0, skipNoMixer: diag.skipNoMixer || 0,
          skipNoSrc: diag.skipNoSrc || 0, skipAttached: diag.skipAttached || 0,
          skipNoEl: diag.skipNoEl || 0
        },
        elState: diag.elState || [],
        queued: diag.queued,
        skippedCors: diag.skippedCors,
        skippedPageOwned: diag.skippedPageOwned,
        tapped: diag.tapped,
        userActive: navigator.userActivation ? !!navigator.userActivation.hasBeenActive : null,
        resumeTries: diag.resumeTries,
        error: diag.error,
        running: !!(ctx && ctx.state === 'running'),
        processing: !!(ctx && ctx.state === 'running' && playing && diag.played > 0),
        outRms: diag.outRms || 0,
        inRms: diag.inRms || 0,
        attachError: diag.attachError || '',
        attachCalls: diag.attachCalls || 0,
        elInfo: diag.elInfo || null,
        instances: window.__musicOffInstances || 1,
        sources: [...attached.values()].map((s) => s ? s.constructor.name : 'null'),
        gains: { bypass: bypass ? Number(bypass.gain.value.toFixed(3)) : null, out: outGain ? Number(outGain.gain.value.toFixed(3)) : null },
        mutedEls: [...attached.keys()].map((el) => !!el.muted)
      });
      return false;
    }
    if (msg.type === 'MO_RETRY_AUDIO') {
      // The popup can ask for another attempt; a real gesture is still needed to unlock sound.
      start();
      return false;
    }
    if (msg.type === 'MO_FULLSCREEN_ON' || msg.type === 'MO_FULLSCREEN_OFF') return false;
    return false;
  });

  document.addEventListener('fullscreenchange', () => {
    if (!chrome.runtime || !chrome.runtime.id) return;
    const on = !!document.fullscreenElement;
    try { chrome.runtime.sendMessage({ type: on ? 'MO_FULLSCREEN_ON' : 'MO_FULLSCREEN_OFF' }).catch(() => {}); } catch (_) {}
  });
})();
