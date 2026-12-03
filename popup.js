/**
 * popup.js - Music Off popup
 *
 * One switch: on or off, everywhere. While it is on, every page processes its own video audio, so no
 * tab has to be activated and Chrome shows no sharing indicator. The button at the bottom is the
 * fallback for pages where the in-page route cannot reach the audio.
 */

'use strict';

const I18N = {
  ar: {
    subtitle: 'إزالة الموسيقى من أي فيديو',
    start: 'شغّل',
    stop: 'وقّف',
    ready: 'مش شغال. دوس شغّل وهو هيشتغل على أي فيديو في أي تاب تلقائي.',
    noMedia: 'شغال. مفيش فيديو في الصفحة دي دلوقتي.',
    working: 'شغال على الفيديو في التاب دي.',
    waiting: 'المتصفح رافض يشغّل الصوت في الصفحة دي. اضغط مرة واحدة جوه الصفحة وهو هيشتغل لوحده بعدها.',
    waitingNoGesture: 'الصفحة دي ما اتلمستش خالص (مفيش أي ضغطة عليها). اضغط مرة جوه الصفحة وبس.',
    waitingHasGesture: 'الصفحة فيها ضغطات فعلًا والمتصفح لسه رافض يشغّل الصوت: دي مشكلة في طريقة الإضافة، ابعتلي الصورة دي.',
    waitingSound: 'ماسك الفيديو، بس لسه مفيش صوت خارج من الموديل. جرب تدوس جوه الصفحة.',
    workingFrames: 'شغال على الفيديو في التاب دي.',
    fallbackNeeded: 'الصوت مش بيتعالج في التاب دي. لو مش عايز تستنى: التقط صوت التاب',
    fallback: 'لو الصوت مش بيتشال: التقط صوت التاب',
    fallbackOn: 'التقاط صوت التاب شغال (المتصفح بيظهر علامة المشاركة)',
    strength: 'قوة إزالة الموسيقى',
    strengthHint: '100% = الموديل لوحده. أقل = بيرجّع نسبة من الصوت الأصلي فالصوت يبقى أطبيعي.',
    gate: 'إسكات الموسيقى',
    gateHint: 'الموسيقى اللي مفيش كلام فوقها بتتسكت خالص، مش بتتخفّض بس. أطفيه لو عايز تسمع كل حاجة.',
    protect: 'حماية الصوت الضعيف',
    protectHint: 'لو الموديل خفّض الكلام أو شاله، بيرجّع من الصوت الأصلي لحد حد أدنى بدل ما يسكته.',
    settings: 'إعدادات',
    lang: 'اللغة',
    about: 'Music Off - إضافة من تطويرنا. بتشغّل موديل RNNoise (رخصة BSD-3) مبني WebAssembly عن طريق @shiguredo/rnnoise-wasm (رخصة Apache-2.0). كل الحساب بيحصل على جهازك، مفيش أي صوت بيتبعت للنت. الكود مفتوح على GitHub.',
    errPage: 'الإضافة بتشتغل على صفحات الويب بس (http / https).',
    errStream: 'مقدرتش أبدأ التقاط التاب.',
    errStreamBusy: 'التاب دي فيها التقاط شغال من قبل. استنى ثانية وجرب تاني.',
    errStart: 'حصل خطأ وأنا ببدأ.'
  },
  en: {
    subtitle: 'Music removal that keeps playing in the background',
    start: 'Start',
    stop: 'Stop',
    ready: 'Off. Press Start and it works on any video in any tab automatically.',
    noMedia: 'On. No video on this page right now.',
    working: 'Processing the video on this tab.',
    waiting: 'The browser has not allowed audio on this page. Click once inside the page and it starts by itself.',
    waitingNoGesture: 'This page has never been clicked at all. One click inside the page is needed.',
    waitingHasGesture: 'The page has had clicks and the browser still refuses audio: that is my bug, send me this screenshot.',
    waitingSound: 'Holding the video, but the model has not produced sound yet. Try clicking inside the page.',
    workingFrames: 'Processing the video on this tab.',
    fallbackNeeded: 'This tab is not being processed. Capture the tab instead:',
    fallback: 'Music still there? Capture this tab',
    fallbackOn: 'Tab capture is running (Chrome shows a sharing indicator)',
    strength: 'Music removal strength',
    strengthHint: '100% = model only. Lower mixes part of the original audio back in, which sounds more natural.',
    gate: 'Silence the music',
    gateHint: 'Music with no voice over it is muted completely, not just turned down. Turn it off to hear everything.',
    protect: 'Protect quiet speech',
    protectHint: 'When the model drops or ducks the voice, mix the original back in down to a minimum level.',
    settings: 'Settings',
    lang: 'Language',
    about: 'Music Off - built here from scratch. It runs the RNNoise model (BSD-3-Clause) compiled to WebAssembly by @shiguredo/rnnoise-wasm (Apache-2.0). Everything runs on your machine; no audio is uploaded. Source on GitHub.',
    errPage: 'Works on web pages only (http / https).',
    errStream: 'Could not start capturing this tab.',
    errStreamBusy: 'This tab already has a capture running. Wait a second and try again.',
    errStart: 'Something went wrong while starting.'
  }
};

let lang = 'ar';
let enabled = false;
let settings = { strength: 100, protect: false, gate: true };
let page = null;
let busy = false;
let vizTimer = null;
let currentTab = null;

const $ = (id) => document.getElementById(id);
const t = (key) => (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;

function applyLang() {
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  $('subtitle').textContent = t('subtitle');
  $('strengthLabel').textContent = t('strength');
  $('strengthHint').textContent = t('strengthHint');
  $('gateLabel').textContent = t('gate');
  $('gateHint').textContent = t('gateHint');
  $('protectLabel').textContent = t('protect');
  $('protectHint').textContent = t('protectHint');
  $('settingsTitle').textContent = t('settings');
  $('langLabel').textContent = t('lang');
  $('aboutText').textContent = t('about');
  const v = chrome.runtime.getManifest().version;
  $('buildInfo').textContent = 'v' + v + ' · ' + BUILD;
  $('fallbackBtn').textContent = t('fallback');
  document.querySelectorAll('#langSwitch button').forEach((b) => {
    b.classList.toggle('active', b.dataset.lang === lang);
  });
  render();
}

function setStatus(text, cls) {
  const el = $('status');
  el.textContent = text;
  el.className = 'status' + (cls ? ' ' + cls : '');
}

function render() {
  $('strength').value = String(settings.strength);
  $('strength').style.setProperty('--fill', settings.strength + '%');
  $('strengthValue').textContent = settings.strength + '%';
  $('protectToggle').classList.toggle('on', !!settings.protect);
  $('protectToggle').setAttribute('aria-checked', settings.protect ? 'true' : 'false');
  $('gateToggle').classList.toggle('on', !!settings.gate);
  $('gateToggle').setAttribute('aria-checked', settings.gate ? 'true' : 'false');

  const power = $('powerBtn');
  power.disabled = busy;
  power.textContent = enabled ? t('stop') : t('start');
  power.classList.toggle('stop', enabled);

  if (!enabled) {
    setStatus(t('ready'), '');
  } else if (page && page.processing) {
    setStatus(t('working'), 'running');
  } else if (page && page.attached > 0 && page.running) {
    setStatus(t('waitingSound'), 'busy');
  } else if (page && page.running) {
    setStatus(t('noMedia'), 'running');
  } else if (page) {
    // This line is the one that decides the next step, so it says which of the two cases it is.
    if (page.userActive === true) setStatus(t('waitingHasGesture'), 'error');
    else if (page.userActive === false) setStatus(t('waitingNoGesture'), 'busy');
    else setStatus(t('waiting'), 'busy');
  } else {
    setStatus(t('noMedia'), 'running');
  }

  renderDiag();

  if (currentTab) {
    $('tabTitle').textContent = currentTab.title || currentTab.url || '';
    $('favicon').src = currentTab.favIconUrl || '';
    $('favicon').hidden = !currentTab.favIconUrl;
  }
  updateVizLoop();
}

function renderDiag() {
  const el = $('diag');
  if (!page) { el.hidden = true; return; }
  const bits = [];
  bits.push('media ' + (page.media || 0) + '/' + (page.attached || 0));
  bits.push('ctx ' + (page.ctx || 'none') + (page.rate ? ' ' + Math.round(page.rate / 1000) + 'k' : ''));
  bits.push('worklet ' + String(page.worklet || 'none').split(':')[0]);
  bits.push('worker ' + String(page.worker || 'none').split(':')[0]);
  bits.push('frames ' + (page.frames || 0));
  if (page.skippedCors) bits.push('cors ' + page.skippedCors);
  if (page.tapped) bits.push('tapped ' + page.tapped);
  if (page.userActive != null) bits.push('gesture ' + (page.userActive ? 'yes' : 'no'));
  if (page.resumeTries) bits.push('resume tries ' + page.resumeTries);
  if (page.skippedPageOwned) bits.push('page-owned ' + page.skippedPageOwned);
  if (page.error) bits.push('err ' + page.error.slice(0, 90));
  el.textContent = bits.join(' · ');
  el.hidden = false;

  const fb = $('fallbackBtn');
  fb.hidden = !(enabled && page && !page.processing);
}

function showError(msg) {
  const el = $('error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

async function readPage() {
  page = null;
  if (!currentTab || currentTab.id == null) return;
  try {
    page = await chrome.tabs.sendMessage(currentTab.id, { type: 'MO_PAGE_QUERY' });
  } catch (_) {
    page = null;
  }
}

async function refresh() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  currentTab = tabs && tabs[0] ? tabs[0] : null;
  const stored = await chrome.storage.local.get(['mo_enabled', 'mo_strength', 'mo_protect', 'mo_gate']).catch(() => ({}));
  enabled = !!(stored && stored.mo_enabled);
  if (stored && typeof stored.mo_strength === 'number') settings.strength = stored.mo_strength;
  if (stored && typeof stored.mo_protect === 'boolean') settings.protect = stored.mo_protect;
  if (stored && typeof stored.mo_gate === 'boolean') settings.gate = stored.mo_gate;
  await readPage();
  render();
}

async function toggle() {
  busy = true;
  showError('');
  render();
  const next = !enabled;
  try {
    await chrome.storage.local.set({ mo_enabled: next });
    enabled = next;
  } catch (_) {
    showError(t('errStart'));
  }
  busy = false;
  await refresh();
}

function getStreamId(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!id) return reject(new Error('no stream id'));
      resolve(id);
    });
  });
}

async function stopCapture(tabId) {
  try { await chrome.runtime.sendMessage({ type: 'MO_REMOVE_TAB', tabId: tabId }); } catch (_) {}
}

/**
 * Tab capture is the fallback, so it has to survive the two things that made it fail before:
 * a capture left running from an earlier attempt ("Cannot capture a tab with an active stream")
 * and the tab's own audio being handled in-page.
 */
async function captureTab() {
  showError('');
  if (!currentTab || !/^https?:/i.test(currentTab.url || '')) {
    showError(t('errPage'));
    return;
  }
  busy = true;
  render();
  const tabId = currentTab.id;
  let streamId = null;
  try {
    await stopCapture(tabId);
    await new Promise((r) => setTimeout(r, 150));
    try {
      streamId = await getStreamId(tabId);
    } catch (err) {
      if (!/active stream/i.test((err && err.message) || '')) throw err;
      // The browser still holds a stream for this tab: drop everything, then ask again.
      await chrome.runtime.sendMessage({ type: 'MO_STOP' }).catch(() => {});
      await new Promise((r) => setTimeout(r, 700));
      streamId = await getStreamId(tabId).catch(() => { throw new Error(t('errStreamBusy')); });
    }
    const resp = await chrome.runtime.sendMessage({ type: 'MO_START', tabId: tabId, streamId: streamId });
    if (!resp || !resp.ok) throw new Error((resp && resp.error) || t('errStart'));
    setStatus(t('fallbackOn'), 'running');
  } catch (err) {
    // Never leave a stream id unconsumed: that is what marks the tab as shared and blocks the next try.
    if (streamId) {
      await chrome.runtime.sendMessage({ type: 'MO_RELEASE_STREAM', streamId: streamId }).catch(() => {});
    }
    showError(t('errStream') + (err && err.message ? ' (' + err.message + ')' : ''));
  } finally {
    busy = false;
    render();
  }
}

function updateVizLoop() {
  const shouldRun = enabled && page && page.processing;
  if (shouldRun && !vizTimer) {
    const tick = () => chrome.runtime.sendMessage({ type: 'MO_VIZ_WANTED' }).catch(() => {});
    vizTimer = setInterval(tick, 900);
    tick();
  } else if (!shouldRun && vizTimer) {
    clearInterval(vizTimer);
    vizTimer = null;
    drawViz(null);
  }
}

// ---- Level display --------------------------------------------------------

const canvas = $('viz');
const ctx2d = canvas.getContext('2d');

function drawViz(data) {
  const w = canvas.width;
  const h = canvas.height;
  ctx2d.clearRect(0, 0, w, h);
  const bars = 40;
  for (let i = 0; i < bars; i++) {
    let v = 0;
    if (data && data.length) {
      const from = Math.floor((i / bars) * data.length);
      const to = Math.max(from + 1, Math.floor(((i + 1) / bars) * data.length));
      let sum = 0;
      for (let k = from; k < to; k++) sum += data[k];
      v = sum / (to - from) / 255;
    }
    const barH = Math.max(3, v * h * 0.95);
    const x = (i + 0.15) * (w / bars);
    const bw = (w / bars) * 0.7;
    const grad = ctx2d.createLinearGradient(0, h - barH, 0, h);
    grad.addColorStop(0, '#a97bff');
    grad.addColorStop(1, '#5b2fd6');
    ctx2d.fillStyle = data ? grad : '#2a2340';
    ctx2d.beginPath();
    ctx2d.roundRect(x, h - barH, bw, barH, 3);
    ctx2d.fill();
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'MO_SPECTRUM') drawViz(msg.data);
  if (msg.type === 'MO_STATE') refresh();
});

// ---- Wiring ---------------------------------------------------------------

$('powerBtn').addEventListener('click', toggle);
$('fallbackBtn').addEventListener('click', captureTab);

$('strength').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  settings.strength = v;
  $('strengthValue').textContent = v + '%';
  e.target.style.setProperty('--fill', v + '%');
  chrome.storage.local.set({ mo_strength: v });
  chrome.runtime.sendMessage({ type: 'MO_SET_STRENGTH', value: v }).catch(() => {});
});

$('gateToggle').addEventListener('click', () => {
  settings.gate = !settings.gate;
  render();
  chrome.storage.local.set({ mo_gate: settings.gate });
  chrome.runtime.sendMessage({ type: 'MO_SET_GATE', value: settings.gate }).catch(() => {});
});

$('protectToggle').addEventListener('click', () => {
  settings.protect = !settings.protect;
  render();
  chrome.storage.local.set({ mo_protect: settings.protect });
  chrome.runtime.sendMessage({ type: 'MO_SET_PROTECT', value: settings.protect }).catch(() => {});
});

$('settingsBtn').addEventListener('click', () => { $('sheet').hidden = false; });
$('sheetClose').addEventListener('click', () => { $('sheet').hidden = true; });

$('langSwitch').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-lang]');
  if (!btn) return;
  lang = btn.dataset.lang;
  chrome.storage.local.set({ mo_lang: lang });
  applyLang();
});

setInterval(() => { if (!busy) refresh(); }, 1200);

const BUILD = '2026-12-03 in-page';

(async function boot() {
  const stored = await chrome.storage.local.get(['mo_lang']).catch(() => ({}));
  lang = stored && stored.mo_lang === 'en' ? 'en' : 'ar';
  applyLang();
  await refresh();
  drawViz(null);
})();
