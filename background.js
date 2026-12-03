/**
 * background.js - Music Off service worker
 *
 * The extension is either on or off. While it is on, every tab it has been allowed to capture has
 * its audio cleaned in the offscreen document and played back from there, so the sound belongs to
 * the extension and keeps going when you switch tabs, minimise the window, or work somewhere else.
 *
 * Chrome only lets an extension capture a tab it has been invoked on: clicking the icon (or the
 * keyboard shortcut) on a tab grants that tab and no other. So while the extension is on, each tab
 * you open the popup on joins automatically, and tabs you never touched keep their own audio.
 *
 * The worker keeps the settings, opens and closes the offscreen document, mutes a tab only once the
 * model is actually producing sound for it, and relays state to the popup.
 */

'use strict';

const DEFAULTS = { strength: 50, protect: false };   // 50 = Balanced: half model, half original
const WATCHDOG_MS = 12000;

let settings = Object.assign({}, DEFAULTS);
let enabled = false;
const live = new Map();          // tabId -> { title, mutedByUs, wasMuted, playing, watchdog }
let offscreenCreating = false;

chrome.storage.local.get(['mo_strength', 'mo_protect'], (stored) => {
  if (typeof stored.mo_strength === 'number') settings.strength = stored.mo_strength;
  if (typeof stored.mo_protect === 'boolean') settings.protect = stored.mo_protect;
});

function persist() {
  chrome.storage.local.set({ mo_strength: settings.strength, mo_protect: settings.protect });
}

function snapshot() {
  return {
    enabled: enabled,
    tabs: Array.from(live.entries()).map(([id, rec]) => ({ id: id, title: rec.title, playing: rec.playing })),
    settings: Object.assign({}, settings)
  };
}

function broadcastState() {
  chrome.runtime.sendMessage({ type: 'MO_STATE', state: snapshot() }).catch(() => {});
}

// ── Offscreen document ──────────────────────────────────────────────────────

async function hasOffscreen() {
  try {
    return await chrome.offscreen.hasDocument();
  } catch (_) {
    return false;
  }
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return true;
  if (offscreenCreating) {
    for (let i = 0; i < 40; i++) {
      if (await hasOffscreen()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }
  offscreenCreating = true;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'Capture the audio of the tabs the user turned the extension on for, run the noise-suppression model on it, and play the cleaned result back.'
    });
  } catch (err) {
    if (!(err && /single offscreen/i.test(err.message || ''))) {
      console.warn('[MusicOff] offscreen:', err && err.message);
    }
  } finally {
    offscreenCreating = false;
  }
  return hasOffscreen();
}

/**
 * Open the audio document and load the model as soon as the extension is on, instead of on the
 * first frame: the model takes about 0.7 s to load, and until it is ready the page keeps its own
 * (unprocessed) audio.
 */
let warmed = false;
function warmEngine() {
  if (warmed) return;
  warmed = true;
  ensureOffscreen()
    .then((ok) => (ok ? toEngine({ type: 'MO_ENGINE_WARM' }, 4) : null))
    .catch(() => { warmed = false; });
}

/** Send a message to the offscreen engine, retrying while the document is still loading. */
async function toEngine(msg, attempts) {
  const tries = attempts || 12;
  for (let i = 0; i < tries; i++) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (_) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  return null;
}

// ── Tabs ───────────────────────────────────────────────────────────────────

async function captureTab(tabId, streamId) {
  if (tabId == null || !streamId) throw new Error('missing tab or stream');
  if (live.has(tabId)) return;

  const ready = await ensureOffscreen();
  if (!ready) throw new Error('could not open the audio document');

  const rec = { title: '', mutedByUs: false, wasMuted: false, playing: false, watchdog: null };
  live.set(tabId, rec);
  try {
    const tab = await chrome.tabs.get(tabId);
    rec.title = tab.title || '';
    rec.wasMuted = !!(tab.mutedInfo && tab.mutedInfo.muted);
  } catch (_) {}

  // The tab is NOT muted here. It keeps its own audio until the engine has actually produced
  // samples for it, so a failure anywhere in the chain leaves the page audible, not silent.
  const res = await toEngine({
    type: 'MO_ENGINE_START',
    tabId: tabId,
    streamId: streamId,
    strength: settings.strength,
    protect: settings.protect
  });

  if (!res || !res.ok) {
    live.delete(tabId);
    // The stream id was issued for this tab; consume and drop it so the tab is not left "shared".
    await toEngine({ type: 'MO_ENGINE_RELEASE', streamId: streamId }, 4);
    throw new Error((res && res.error) || 'the audio engine did not start');
  }

  injectHelper(tabId);
  armWatchdog(tabId, rec);
}

async function stopTab(tabId, silent) {
  const rec = live.get(tabId);
  live.delete(tabId);
  if (rec) {
    clearTimeout(rec.watchdog);
    if (rec.mutedByUs) chrome.tabs.update(tabId, { muted: false }).catch(() => {});
  }
  await toEngine({ type: 'MO_ENGINE_STOP_TAB', tabId: tabId }, 4);
  if (!silent) broadcastState();
}

async function stopEverything(silent) {
  enabled = false;
  const ids = Array.from(live.keys());
  for (const id of ids) {
    const rec = live.get(id);
    if (rec) {
      clearTimeout(rec.watchdog);
      if (rec.mutedByUs) chrome.tabs.update(id, { muted: false }).catch(() => {});
    }
    live.delete(id);
  }
  await toEngine({ type: 'MO_ENGINE_STOP_ALL' }, 4);
  if (!silent) broadcastState();
}

function armWatchdog(tabId, rec) {
  clearTimeout(rec.watchdog);
  rec.watchdog = setTimeout(() => {
    if (live.get(tabId) !== rec || rec.playing) return;
    stopTab(tabId, true).then(() => {
      broadcastState();
      chrome.runtime
        .sendMessage({
          type: 'MO_STATUS',
          state: 'error',
          tabId: tabId,
          error: 'the audio engine did not start producing sound'
        })
        .catch(() => {});
    });
  }, WATCHDOG_MS);
}

/** Release every capture this extension could still be holding, so no tab keeps a sharing badge. */
async function releaseAllCaptures() {
  try { await stopEverything(true); } catch (_) {}
  try {
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  } catch (_) {}
}

function injectHelper(tabId) {
  chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['content.js'] }).catch(() => {});
}

// ── Messages ───────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  // content.js: a page entering fullscreen while captured gets windowed fullscreen only, so the
  // window is put into real fullscreen instead and restored on exit.
  if (msg.type === 'MO_FULLSCREEN_ON' || msg.type === 'MO_FULLSCREEN_OFF') {
    if (!sender.tab || !live.has(sender.tab.id)) return false;
    const winId = sender.tab.windowId;
    const key = 'moWindowState_' + winId;
    if (msg.type === 'MO_FULLSCREEN_ON') {
      chrome.windows.get(winId, (win) => {
        if (!win || win.state === 'fullscreen') return;
        chrome.storage.local.set({ [key]: win.state || 'maximized' });
        chrome.windows.update(winId, { state: 'fullscreen' }).catch(() => {});
      });
    } else {
      chrome.storage.local.get([key], (res) => {
        chrome.windows.update(winId, { state: res[key] || 'maximized' }).catch(() => {});
      });
    }
    return false;
  }

  switch (msg.type) {
    case 'MO_GET_STATE':
      sendResponse(snapshot());
      return false;

    case 'MO_START':
      enabled = true;
      captureTab(msg.tabId, msg.streamId)
        .then(() => sendResponse({ ok: true, state: snapshot() }))
        .catch((err) => {
          enabled = live.size > 0;
          broadcastState();
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        });
      return true;

    case 'MO_ADD_TAB':
      if (!enabled) { sendResponse({ ok: false, error: 'off' }); return false; }
      captureTab(msg.tabId, msg.streamId)
        .then(() => sendResponse({ ok: true, state: snapshot() }))
        .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
      return true;

    case 'MO_RELEASE_STREAM':
      ensureOffscreen()
        .then((ok) => (ok ? toEngine({ type: 'MO_ENGINE_RELEASE', streamId: msg.streamId }, 4) : null))
        .then((r) => sendResponse({ ok: !!(r && r.ok), released: !!(r && r.released) }))
        .catch(() => sendResponse({ ok: false }));
      return true;

    case 'MO_REMOVE_TAB':
      stopTab(msg.tabId, false).then(() => sendResponse({ ok: true, state: snapshot() }));
      return true;

    case 'MO_STOP':
      stopEverything(false).then(() => sendResponse({ ok: true, state: snapshot() }));
      return true;

    case 'MO_SET_STRENGTH':
      settings.strength = Math.max(0, Math.min(100, Math.round(Number(msg.value) || 0)));
      persist();
      toEngine({ type: 'MO_ENGINE_STRENGTH', value: settings.strength }, 2);
      sendResponse({ ok: true });
      return false;

    case 'MO_SET_GATE':
      toEngine({ type: 'MO_ENGINE_GATE', value: !!msg.value }, 2);
      sendResponse({ ok: true });
      return false;

    case 'MO_SET_PROTECT':
      settings.protect = !!msg.value;
      persist();
      toEngine({ type: 'MO_ENGINE_PROTECT', value: settings.protect }, 2);
      sendResponse({ ok: true });
      return false;

    case 'MO_STATUS':
      if (msg.state === 'active' && msg.tabId != null) {
        const rec = live.get(msg.tabId);
        if (rec && !rec.playing) {
          rec.playing = true;
          clearTimeout(rec.watchdog);
          if (!rec.wasMuted) {
            const tabId = msg.tabId;
            chrome.tabs
              .update(tabId, { muted: true })
              .then(() => { const r = live.get(tabId); if (r) r.mutedByUs = true; })
              .catch(() => {});
          }
          broadcastState();
        }
      }
      if ((msg.state === 'error' || msg.state === 'stopped') && msg.tabId != null) {
        const rec = live.get(msg.tabId);
        if (rec) {
          clearTimeout(rec.watchdog);
          if (rec.mutedByUs) chrome.tabs.update(msg.tabId, { muted: false }).catch(() => {});
          live.delete(msg.tabId);
          if (live.size === 0) enabled = false;
          broadcastState();
        }
      }
      return false;

    default:
      return false;
  }
});

// ── Tab lifecycle ──────────────────────────────────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  if (live.has(tabId)) stopTab(tabId, true).then(broadcastState);
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!live.has(tabId)) return;
  if (info.status === 'complete') injectHelper(tabId);
  if (info.title) {
    const rec = live.get(tabId);
    if (rec) rec.title = info.title;
  }
});

// ── In-page route: frames from the page to the engine ──────────────────────

/**
 * The model cannot run inside a page: YouTube and Facebook refuse a worker built from an extension
 * URL or from a blob. So the page keeps only what has to be in the page (an audio worklet that taps
 * the media and plays the result back) and every frame travels here to the offscreen engine.
 */
// The offscreen document's own port to this worker. It exists only to be handed the page's port:
// once the two are joined, frames go straight between the page and the engine and this worker is
// out of the audio path.
let enginePort = null;

chrome.runtime.onConnect.addListener((port) => {
  if (!port) return;

  if (port.name === 'mo-engine') {
    enginePort = port;
    port.onDisconnect.addListener(() => { if (enginePort === port) enginePort = null; });
    return;
  }

  if (port.name !== 'mo-page') return;
  const tabId = port.sender && port.sender.tab ? port.sender.tab.id : null;
  // Every frame on a page has its own port, and one frame's frames must not share engine state with
  // another's: the model's caches are order-dependent, so two interleaved streams corrupt both. The
  // key names a frame, not just a tab.
  const frameId = port.sender && typeof port.sender.frameId === 'number' ? port.sender.frameId : 0;
  const streamKey = (tabId == null ? 'tab' : tabId) + ':' + frameId;
  // No local copy: a port whose settings message never arrived used to leave this null, and every
  // frame then reached the engine with no strength at all.

  const handOff = () => {
    if (!enginePort) return false;
    try {
      enginePort.postMessage({ type: 'peer', port: port, tabId: tabId, key: streamKey }, [port]);
      self.__moPorts = self.__moPorts || { ok: 0, fail: 0, noEngine: 0 };
      self.__moPorts.ok++;
      return true;
    } catch (err) {
      self.__moPorts = self.__moPorts || { ok: 0, fail: 0, noEngine: 0 };
      self.__moPorts.fail++;
      self.__moPorts.lastError = String((err && err.message) || err);
      return false;
    }
  };
  if (!enginePort) { self.__moPorts = self.__moPorts || { ok: 0, fail: 0, noEngine: 0 }; self.__moPorts.noEngine++; }

  // Only one of the two routes may be live for a given port. Hand the port to the engine first and
  // attach the fallback forwarder only if that fails: attaching both kept the worker in the audio
  // path even after a successful handoff.
  const attachForwarder = () => {
    if (port.__moForwarding) return;
    port.__moForwarding = true;
    port.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'init' || msg.type === 'settings') {
      if (msg.settings && typeof msg.settings === 'object') Object.assign(settings, msg.settings);
      warmEngine();
      ensureOffscreen()
        .then((ok) => (ok ? toEngine({ type: 'MO_ENGINE_PAGE_SETTINGS', tabId: tabId, key: streamKey, settings: settings }, 2) : null))
        .catch(() => {});
      return;
    }

    if (msg.type !== 'frame' || tabId == null) return;
    ensureOffscreen()
      .then((ok) => (ok ? toEngine({ type: 'MO_ENGINE_PAGE_FRAME', tabId: tabId, key: streamKey, frame: msg.frame, settings: settings, strength: msg.strength }, 6) : null))
      .then((res) => {
        if (res && res.ok) port.postMessage({ type: 'frame', frame: res.frame });
        else port.postMessage({ type: 'error', error: (res && res.error) || 'the engine did not answer' });
      })
      .catch(() => {});
  });

  };

  // Try the direct route, but only trust it once the engine confirms it received the port. If the
  // confirmation does not come, fall back to forwarding so audio keeps flowing.
  let settled = false;
  const confirmHandoff = (msg) => {
    if (settled || !msg || msg.type !== 'peer-ready') return;
    if (msg.tabId !== tabId) return;
    settled = true;
    self.__moPorts = self.__moPorts || { ok: 0, fail: 0, noEngine: 0 };
    self.__moPorts.peerConfirmed = (self.__moPorts.peerConfirmed || 0) + 1;
  };
  const fallbackTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    self.__moPorts = self.__moPorts || { ok: 0, fail: 0, noEngine: 0 };
    self.__moPorts.fellBack = (self.__moPorts.fellBack || 0) + 1;
    attachForwarder();
  }, 400);
  if (enginePort) enginePort.onMessage.addListener(confirmHandoff);
  ensureOffscreen()
    .then((ok) => {
      if (!(ok && handOff())) {
        clearTimeout(fallbackTimer);
        if (!settled) { settled = true; attachForwarder(); }
      }
    })
    .catch(() => { clearTimeout(fallbackTimer); if (!settled) { settled = true; attachForwarder(); } });

  port.onDisconnect.addListener(() => {
    if (tabId != null) toEngine({ type: 'MO_ENGINE_PAGE_STOP', tabId: tabId }, 2);
  });
});

// ── Reach every tab that plays sound ───────────────────────────────────────

/**
 * A tab that was already open when the extension was installed or reloaded has no content script.
 * Injecting the same file into every web tab closes that gap; the file guards itself against running
 * twice, so this is safe to repeat.
 */
async function injectEverywhere() {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  for (const tab of tabs) {
    if (!tab.id || !/^https?:/i.test(tab.url || '')) continue;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    } catch (_) {}
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.mo_enabled) return;
  if (changes.mo_enabled.newValue) {
    // In-page is the only default path: nothing may be capturing a tab while it is on.
    warmEngine();   // load the model now, not on the first frame of the next video
    releaseAllCaptures().then(injectEverywhere);
  } else {
    releaseAllCaptures();
  }
});

chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.get(['mo_enabled'], (s) => {
    if (s && s.mo_enabled) releaseAllCaptures().then(injectEverywhere).then(warmEngine);
  });
});

// A reloaded extension can inherit a tab capture from the previous session; drop it on wake.
chrome.storage.local.get(['mo_enabled'], (s) => {
  if (s && s.mo_enabled) releaseAllCaptures().then(injectEverywhere).then(warmEngine);
});

// ── Keyboard shortcut: turn the extension on or off everywhere ─────────────

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-filter') return;
  const stored = await chrome.storage.local.get(['mo_enabled']).catch(() => ({}));
  const next = !(stored && stored.mo_enabled);
  chrome.storage.local.set({ mo_enabled: next });
  if (!next) await stopEverything(true);
  broadcastState();
});

chrome.runtime.onInstalled.addListener(() => {
  // Write a default only for a key that has never been set. persist() writes both keys from the
  // in-memory copy, which can still be the default before storage has been read, and that would
  // quietly reset a strength the user had already chosen.
  chrome.storage.local.get(['mo_strength', 'mo_protect'], (r) => {
    const patch = {};
    if (r.mo_strength === undefined) patch.mo_strength = DEFAULTS.strength;
    if (r.mo_protect === undefined) patch.mo_protect = DEFAULTS.protect;
    if (Object.keys(patch).length) chrome.storage.local.set(patch);
  });
});
