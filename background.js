/**
 * background.js - Music Off service worker
 *
 * One tab is pinned at a time. Its audio is captured, cleaned in the offscreen document and played
 * back from there, so the sound belongs to the extension and keeps going when you switch tabs,
 * minimise the window, or work somewhere else.
 *
 * The worker keeps the settings, opens and closes the offscreen document, mutes the captured tab
 * so the original does not play on top of the cleaned version, and relays state to the popup.
 */

'use strict';

const DEFAULTS = { strength: 90, protect: true };

let settings = Object.assign({}, DEFAULTS);
let session = null;           // { tabId, title, mutedByUs, wasMuted, playing } - the pinned tab, null when off
let offscreenCreating = false;
let watchdog = null;

chrome.storage.local.get(['mo_strength', 'mo_protect'], (stored) => {
  if (typeof stored.mo_strength === 'number') settings.strength = stored.mo_strength;
  if (typeof stored.mo_protect === 'boolean') settings.protect = stored.mo_protect;
});

function persist() {
  chrome.storage.local.set({ mo_strength: settings.strength, mo_protect: settings.protect });
}

function stateSnapshot() {
  return {
    active: !!session,
    tabId: session ? session.tabId : null,
    title: session ? session.title : '',
    settings: Object.assign({}, settings)
  };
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
      justification: 'Capture the pinned tab audio, run the noise-suppression model on it, and play the cleaned result back.'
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

// ── Session ────────────────────────────────────────────────────────────────

async function startSession(tabId, streamId) {
  if (tabId == null || !streamId) throw new Error('missing tab or stream');
  await stopSession(true);

  const ready = await ensureOffscreen();
  if (!ready) throw new Error('could not open the audio document');

  // The tab is NOT muted here. It keeps its own audio until the engine has actually produced
  // samples, so a failure anywhere in the chain leaves the page audible instead of silent.
  session = { tabId: tabId, title: '', mutedByUs: false, wasMuted: false, playing: false };
  try {
    const tab = await chrome.tabs.get(tabId);
    session.title = tab.title || '';
    session.wasMuted = !!(tab.mutedInfo && tab.mutedInfo.muted);
  } catch (_) {}

  const res = await toEngine({
    type: 'MO_ENGINE_START',
    streamId: streamId,
    tabId: tabId,
    strength: settings.strength,
    protect: settings.protect
  });

  if (!res || !res.ok) {
    await stopSession(true);
    throw new Error((res && res.error) || 'the audio engine did not start');
  }

  injectHelper(tabId);
  armWatchdog(session);
  return session;
}

/** If no samples come out of the model, give up loudly instead of sitting in silence. */
function armWatchdog(target) {
  clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    if (!session || session !== target || session.playing) return;
    stopSession(true).then(() => {
      broadcastState();
      chrome.runtime
        .sendMessage({ type: 'MO_STATUS', state: 'error', error: 'the audio engine did not start producing sound' })
        .catch(() => {});
    });
  }, 12000);
}

async function stopSession(silent) {
  clearTimeout(watchdog);
  const current = session;
  session = null;
  if (current && current.tabId != null && current.mutedByUs) {
    chrome.tabs.update(current.tabId, { muted: false }).catch(() => {});
  }
  await toEngine({ type: 'MO_ENGINE_STOP' }, 4);
  if (!silent) broadcastState();
}

function broadcastState() {
  chrome.runtime.sendMessage({ type: 'MO_STATE', state: stateSnapshot() }).catch(() => {});
}

function injectHelper(tabId) {
  chrome.scripting
    .executeScript({ target: { tabId: tabId }, files: ['content.js'] })
    .catch(() => {});
}

// ── Messages ───────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  // content.js: a page entering fullscreen while captured gets windowed fullscreen only, so the
  // window is put into real fullscreen instead and restored on exit.
  if (msg.type === 'MO_FULLSCREEN_ON' || msg.type === 'MO_FULLSCREEN_OFF') {
    if (!sender.tab || !session || sender.tab.id !== session.tabId) return false;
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
      sendResponse(stateSnapshot());
      return false;

    case 'MO_START':
      startSession(msg.tabId, msg.streamId)
        .then(() => sendResponse({ ok: true, state: stateSnapshot() }))
        .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
      return true;

    case 'MO_STOP':
      stopSession(false).then(() => sendResponse({ ok: true, state: stateSnapshot() }));
      return true;

    case 'MO_SET_STRENGTH':
      settings.strength = Math.max(0, Math.min(100, Math.round(Number(msg.value) || 0)));
      persist();
      toEngine({ type: 'MO_ENGINE_STRENGTH', value: settings.strength }, 2);
      sendResponse({ ok: true });
      return false;

    case 'MO_SET_PROTECT':
      settings.protect = !!msg.value;
      persist();
      toEngine({ type: 'MO_ENGINE_PROTECT', value: settings.protect }, 2);
      sendResponse({ ok: true });
      return false;

    case 'MO_STATUS':
      if (msg.state === 'active' && session && !session.playing) {
        session.playing = true;
        clearTimeout(watchdog);
        if (!session.wasMuted) {
          const tabId = session.tabId;
          chrome.tabs
            .update(tabId, { muted: true })
            .then(() => { if (session && session.tabId === tabId) session.mutedByUs = true; })
            .catch(() => {});
        }
      }
      if (session && (msg.state === 'error' || msg.state === 'stopped')) {
        const tabId = session.tabId;
        const restore = session.mutedByUs;
        session = null;
        if (tabId != null && restore) chrome.tabs.update(tabId, { muted: false }).catch(() => {});
      }
      return false;

    default:
      return false;
  }
});

// ── Tab lifecycle ──────────────────────────────────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  if (session && session.tabId === tabId) stopSession(false);
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!session || session.tabId !== tabId) return;
  if (info.status === 'complete') injectHelper(tabId);
});

// ── Keyboard shortcut ──────────────────────────────────────────────────────

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-filter') return;
  if (session) {
    await stopSession(false);
    return;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || !/^https?:/i.test(tab.url || '')) return;
    const streamId = await new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        id ? resolve(id) : reject(new Error('no stream id'));
      });
    });
    await startSession(tab.id, streamId);
    broadcastState();
  } catch (err) {
    console.warn('[MusicOff] shortcut:', err && err.message);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['mo_strength'], (r) => {
    if (r.mo_strength === undefined) persist();
  });
});
