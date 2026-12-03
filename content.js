/**
 * content.js - runs on every web page.
 *
 * While the extension is on, this takes the audio of the page's own media elements, runs it through
 * the model in a worker, and plays the cleaned result. Nothing is captured at the tab level, so
 * Chrome shows no sharing indicator, and it works on every tab without being invoked on each one.
 *
 * Safety rules, because a mistake here silences the video:
 *  - a media element is only taken over when the page's audio context is actually running;
 *  - the element's audio always has a path to the speakers: either bypassed (untouched) or
 *    processed, and the worklet falls back to the page's own audio when the model has nothing ready;
 *  - media that would be silenced by WebAudio (cross-origin without CORS) is left alone.
 */

(function () {
  'use strict';

  if (window.__musicOff) return;
  window.__musicOff = true;

  const FRAME = 480;
  const CHANNELS = 2;

  let enabled = false;
  let settings = { strength: 90, protect: true };
  let ctx = null;
  let mixer = null;
  let bypass = null;
  let outGain = null;
  let bridge = null;
  let worker = null;
  let workerReady = false;
  let scanning = null;
  const attached = new Map();

  function log() {
    try { console.debug.apply(console, ['[MusicOff]'].concat(Array.from(arguments))); } catch (_) {}
  }

  function resume() {
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  function setRouting(processed) {
    if (!bypass || !outGain || !ctx) return;
    const now = ctx.currentTime;
    const on = processed && workerReady;
    try {
      outGain.gain.setTargetAtTime(on ? 1 : 0, now, 0.01);
      bypass.gain.setTargetAtTime(on ? 0 : 1, now, 0.01);
    } catch (_) {}
  }

  function startWorker() {
    if (worker) return;
    try {
      worker = new Worker(chrome.runtime.getURL('page-worker.js'), { type: 'module' });
    } catch (err) {
      log('worker failed', err && err.message);
      return;
    }
    worker.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'ready') {
        workerReady = true;
        setRouting(true);
      } else if (msg.type === 'frame' && bridge) {
        bridge.port.postMessage({ type: 'frame', frame: msg.frame }, [msg.frame.buffer]);
      } else if (msg.type === 'error') {
        workerReady = false;
        setRouting(false);
        log('model error', msg.error);
      }
    };
    worker.postMessage({ type: 'init', strength: settings.strength, protect: settings.protect });
  }

  async function ensureGraph() {
    if (ctx) {
      resume();
      return ctx.state === 'running';
    }
    try {
      ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    } catch (_) {
      return false;
    }
    try { await ctx.resume(); } catch (_) {}
    if (ctx.state !== 'running') return false;

    try {
      await ctx.audioWorklet.addModule(chrome.runtime.getURL('page-bridge.js'));
    } catch (err) {
      log('worklet failed', err && err.message);
      return false;
    }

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

    startWorker();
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
      return !!el.crossOrigin;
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
      log('attached', el.tagName, el.currentSrc ? 'media' : '');
    } catch (err) {
      // Already connected to another context, or a tainted stream: never touch it again.
      attached.set(el, null);
    }
  }

  function scan() {
    if (!ctx) return;
    const media = document.querySelectorAll('video, audio');
    for (const el of media) attach(el);
    for (const [el, source] of attached) {
      if (!el.isConnected) {
        try { source && source.disconnect(); } catch (_) {}
        attached.delete(el);
      }
    }
  }

  async function start() {
    if (scanning) return;
    // Nothing to do on a page with no media: no context, no model, no memory used.
    if (!document.querySelector('video, audio')) return;
    scanning = true;
    try {
      const ready = await ensureGraph();
      if (!ready) return;               // stays off until a gesture lets the context run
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
    if (!ctx || ctx.state !== 'running') { start(); return; }
    if (!workerReady) startWorker();
    scan();
  };
  document.addEventListener('play', unlock, true);
  document.addEventListener('click', unlock, true);
  document.addEventListener('keydown', unlock, true);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) unlock(); });

  // New media can appear at any time (single page apps, infinite feeds).
  try {
    const observer = new MutationObserver(() => { if (enabled) { if (ctx) scan(); else start(); } });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
  } catch (_) {}

  setInterval(() => { if (enabled) { if (ctx) scan(); else start(); } }, 2000);

  // ---- Settings and state --------------------------------------------------

  chrome.storage.local.get(['mo_enabled', 'mo_strength', 'mo_protect'], (stored) => {
    if (typeof stored.mo_strength === 'number') settings.strength = stored.mo_strength;
    if (typeof stored.mo_protect === 'boolean') settings.protect = stored.mo_protect;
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
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (msg.type === 'MO_PAGE_QUERY') {
      sendResponse({
        attached: attached.size,
        media: document.querySelectorAll('video, audio').length,
        running: !!(ctx && ctx.state === 'running'),
        processing: !!(ctx && ctx.state === 'running' && workerReady)
      });
      return false;
    }
    // Fullscreen helper for the tab-capture fallback: while a tab is being captured, an element's
    // fullscreen request only gets windowed fullscreen, so the window is put into real fullscreen.
    if (msg.type === 'MO_FULLSCREEN_ON' || msg.type === 'MO_FULLSCREEN_OFF') return false;
    return false;
  });

  document.addEventListener('fullscreenchange', () => {
    if (!chrome.runtime || !chrome.runtime.id) return;
    const on = !!document.fullscreenElement;
    try { chrome.runtime.sendMessage({ type: on ? 'MO_FULLSCREEN_ON' : 'MO_FULLSCREEN_OFF' }).catch(() => {}); } catch (_) {}
  });
})();
