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

  if (window.__musicOff) return;
  window.__musicOff = true;

  const FRAME = 480;
  const CHANNELS = 2;

  let enabled = false;
  let settings = { strength: 100, protect: false, gate: true };
  let ctx = null;
  let mixer = null;
  let bypass = null;
  let outGain = null;
  let bridge = null;
  let worker = null;
  let workerReady = false;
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
    userActive: null,
    resumeTries: 0,
    error: ''
  };

  function log() {
    try { console.debug.apply(console, ['[MusicOff]'].concat(Array.from(arguments))); } catch (_) {}
  }

  const errText = (err) => (err && err.message) || String(err || '');

  function setRouting(processed) {
    if (!bypass || !outGain || !ctx) return;
    const now = ctx.currentTime;
    const on = processed && workerReady;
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

  function attachWorker(w) {
    worker = w;
    worker.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'ready') {
        workerReady = true;
        setRouting(true);
      } else if (msg.type === 'frame' && bridge) {
        diag.frames++;
        bridge.port.postMessage({ type: 'frame', frame: msg.frame }, [msg.frame.buffer]);
      } else if (msg.type === 'error') {
        workerReady = false;
        setRouting(false);
        diag.error = 'model: ' + errText(msg.error);
        log('model error', diag.error);
      }
    };
    worker.postMessage({ type: 'init', strength: settings.strength, protect: settings.protect, gate: settings.gate });
  }

  /**
   * A page's security policy can refuse a worker built from a chrome-extension:// URL (YouTube
   * does), so the fallback builds the same code from a blob. The bundle carries the model, the
   * chain and the handler in one file, because a blob module cannot resolve relative imports.
   */
  async function startWorker() {
    if (worker) return;
    const url = chrome.runtime.getURL('page-worker-bundle.js');
    try {
      attachWorker(new Worker(url, { type: 'module' }));
      diag.worker = 'extension';
      return;
    } catch (err) {
      diag.worker = 'extension-refused: ' + errText(err);
    }
    try {
      const code = await (await fetch(url)).text();
      const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      attachWorker(new Worker(blobUrl, { type: 'module' }));
      diag.worker = 'blob';
    } catch (err) {
      diag.error = 'worker: ' + errText(err);
      diag.worker = 'failed';
      log('worker failed', diag.error);
    }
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
      processorOptions: { frame: FRAME, channels: CHANNELS }
    });

    mixer.connect(bridge);
    bridge.connect(outGain);
    outGain.connect(ctx.destination);
    mixer.connect(bypass);
    bypass.connect(ctx.destination);
    setRouting(false);

    bridge.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'frame' && worker) {
        worker.postMessage({ type: 'frame', frame: msg.frame }, [msg.frame.buffer]);
      }
    };

    await startWorker();
    return true;
  }

  /** WebAudio silences media it cannot read: cross-origin without CORS. Leave those alone. */
  function attachable(el) {
    if (!el || attached.has(el)) return false;
    const src = el.currentSrc || el.src || '';
    if (!src) return false;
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

  function attach(el) {
    if (!ctx || !mixer || !attachable(el)) return;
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
        diag.skippedPageOwned++;
        log('could not take over element', errText(err2));
      }
    }
  }

  function scan() {
    if (!ctx) return;
    diag.media = document.querySelectorAll('video, audio').length;
    for (const el of document.querySelectorAll('video, audio')) attach(el);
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
    if (!workerReady) startWorker();
    scan();
  };
  // Autoplay policy: the context can only start once the page has seen a gesture. Media that is
  // already playing means the page has had one, so play events are the main trigger.
  document.addEventListener('play', unlock, true);
  document.addEventListener('playing', unlock, true);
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

  setInterval(() => {
    if (!enabled) return;
    if (!ctx) { start(); return; }
    if (ctx.state !== 'running') { tryResume(); return; }
    scan();
  }, 1500);

  // ---- Settings and state --------------------------------------------------

  chrome.storage.local.get(['mo_enabled', 'mo_strength', 'mo_protect', 'mo_gate'], (stored) => {
    if (typeof stored.mo_strength === 'number') settings.strength = stored.mo_strength;
    if (typeof stored.mo_protect === 'boolean') settings.protect = stored.mo_protect;
    if (typeof stored.mo_gate === 'boolean') settings.gate = stored.mo_gate;
    enabled = !!stored.mo_enabled;
    applyState();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.mo_enabled) {
      enabled = !!changes.mo_enabled.newValue;
      applyState();
    }
    if (changes.mo_strength && worker) worker.postMessage({ type: 'strength', value: changes.mo_strength.newValue });
    if (changes.mo_protect && worker) worker.postMessage({ type: 'protect', value: changes.mo_protect.newValue });
    if (changes.mo_gate && worker) worker.postMessage({ type: 'gate', value: changes.mo_gate.newValue });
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
        frames: diag.frames,
        skippedCors: diag.skippedCors,
        skippedPageOwned: diag.skippedPageOwned,
        tapped: diag.tapped,
        userActive: navigator.userActivation ? !!navigator.userActivation.hasBeenActive : null,
        resumeTries: diag.resumeTries,
        error: diag.error,
        running: !!(ctx && ctx.state === 'running'),
        processing: !!(ctx && ctx.state === 'running' && workerReady && diag.frames > 0)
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
