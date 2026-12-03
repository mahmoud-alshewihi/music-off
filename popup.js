/**
 * popup.js - Music Off popup
 *
 * Starts and stops filtering on the tab it was opened from, and drives the two controls: how much
 * of the model output to keep (strength) and whether quiet speech is protected.
 */

'use strict';

const I18N = {
  ar: {
    subtitle: 'إزالة الموسيقى - والصوت بيكمل في الخلفية',
    ready: 'جاهز للتشغيل على التاب دي',
    loading: 'بجهّز الموديل…',
    running: 'شغال. الصوت بيكمل لو غيّرت التاب أو صغّرت النافذة.',
    runningOther: 'شغال على تاب تانية',
    start: 'شغّل على التاب دي',
    stop: 'وقّف',
    strength: 'قوة إزالة الموسيقى',
    strengthHint: '100% = الموديل لوحده. أقل = بيرجّع نسبة من الصوت الأصلي فالصوت يبقى أطبيعي.',
    protect: 'حماية الصوت الضعيف',
    protectHint: 'لو الموديل خفّض الكلام أو شاله، بيرجّع من الصوت الأصلي لحد حد أدنى بدل ما يسكته.',
    settings: 'إعدادات',
    lang: 'اللغة',
    about: 'Music Off - إضافة من تطويرنا. بتشغّل موديل RNNoise (رخصة BSD-3) مبني WebAssembly عن طريق @shiguredo/rnnoise-wasm (رخصة Apache-2.0). كل الحساب بيحصل على جهازك، مفيش أي صوت بيتبعت للنت. الكود مفتوح على GitHub.',
    errPage: 'الإضافة بتشتغل على صفحات الويب بس (http / https).',
    errStream: 'مقدرتش أبدأ الالتقاط. جرّب تعمل ريفريش للتاب وتتأكد إن الصوت شغال.',
    errStart: 'حصل خطأ وأنا ببدأ.'
  },
  en: {
    subtitle: 'Music removal that keeps playing in the background',
    ready: 'Ready on this tab',
    loading: 'Loading the model…',
    running: 'Running. Audio keeps playing when you switch tabs or minimise the window.',
    runningOther: 'Running on another tab',
    start: 'Start on this tab',
    stop: 'Stop',
    strength: 'Music removal strength',
    strengthHint: '100% = model only. Lower mixes part of the original audio back in, which sounds more natural.',
    protect: 'Protect quiet speech',
    protectHint: 'When the model drops or ducks the voice, mix the original back in down to a minimum level.',
    settings: 'Settings',
    lang: 'Language',
    about: 'Music Off - built here from scratch. It runs the RNNoise model (BSD-3-Clause) compiled to WebAssembly by @shiguredo/rnnoise-wasm (Apache-2.0). Everything runs on your machine; no audio is uploaded. Source on GitHub.',
    errPage: 'Works on web pages only (http / https).',
    errStream: 'Could not start capture. Reload the tab and make sure the page is playing audio.',
    errStart: 'Something went wrong while starting.'
  }
};

let lang = 'ar';
let state = { active: false, tabId: null, title: '', settings: { strength: 90, protect: true } };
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
  $('protectLabel').textContent = t('protect');
  $('protectHint').textContent = t('protectHint');
  $('settingsTitle').textContent = t('settings');
  $('langLabel').textContent = t('lang');
  $('aboutText').textContent = t('about');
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
  const strength = state.settings.strength;
  const protect = state.settings.protect;

  $('strength').value = String(strength);
  $('strength').style.setProperty('--fill', strength + '%');
  $('strengthValue').textContent = strength + '%';
  $('protectToggle').classList.toggle('on', !!protect);
  $('protectToggle').setAttribute('aria-checked', protect ? 'true' : 'false');

  const powerBtn = $('powerBtn');
  powerBtn.disabled = busy;
  powerBtn.textContent = state.active ? t('stop') : t('start');
  powerBtn.classList.toggle('stop', !!state.active);

  if (state.active) {
    const onThisTab = currentTab && currentTab.id === state.tabId;
    const text = busy ? t('loading') : onThisTab ? t('running') : t('runningOther') + (state.title ? ': ' + state.title : '');
    setStatus(text, busy ? 'busy' : 'running');
    if (state.title) {
      $('tabTitle').textContent = state.title;
      $('tabTitle').hidden = false;
    }
  } else {
    setStatus(busy ? t('loading') : t('ready'), busy ? 'busy' : '');
    if (currentTab) {
      $('tabTitle').textContent = currentTab.title || currentTab.url || '';
      $('favicon').src = currentTab.favIconUrl || '';
      $('favicon').hidden = !currentTab.favIconUrl;
    }
  }
}

function showError(msg) {
  const el = $('error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

async function refresh() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  currentTab = tabs && tabs[0] ? tabs[0] : null;
  const resp = await chrome.runtime.sendMessage({ type: 'MO_GET_STATE' }).catch(() => null);
  if (resp) state = resp;
  render();
  updateVizLoop();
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

async function startOnCurrentTab() {
  showError('');
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const tab = tabs && tabs[0];
  if (!tab || !/^https?:/i.test(tab.url || '')) {
    showError(t('errPage'));
    return;
  }
  busy = true;
  render();
  try {
    const streamId = await getStreamId(tab.id);
    const resp = await chrome.runtime.sendMessage({ type: 'MO_START', tabId: tab.id, streamId: streamId });
    if (!resp || !resp.ok) throw new Error((resp && resp.error) || t('errStart'));
    if (resp.state) state = resp.state;
  } catch (err) {
    showError(t('errStream') + (err && err.message ? ' (' + err.message + ')' : ''));
  } finally {
    busy = false;
    render();
    updateVizLoop();
  }
}

async function stop() {
  busy = true;
  render();
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'MO_STOP' });
    if (resp && resp.state) state = resp.state;
  } catch (_) {}
  busy = false;
  render();
  updateVizLoop();
}

function updateVizLoop() {
  if (state.active && !vizTimer) {
    const tick = () => chrome.runtime.sendMessage({ type: 'MO_VIZ_WANTED' }).catch(() => {});
    vizTimer = setInterval(tick, 900);
    tick();
  } else if (!state.active && vizTimer) {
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
  if (msg.type === 'MO_STATUS') {
    if (msg.state === 'loading') setStatus(t('loading'), 'busy');
    if (msg.state === 'active') setStatus(t('running'), 'running');
    if (msg.state === 'stopped') refresh();
    if (msg.state === 'error') {
      showError(msg.error || t('errStart'));
      setStatus(t('errStart'), 'error');
    }
  }
  if (msg.type === 'MO_STATE') refresh();
});

// ---- Wiring ---------------------------------------------------------------

$('powerBtn').addEventListener('click', () => {
  if (state.active) stop(); else startOnCurrentTab();
});

$('strength').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  $('strengthValue').textContent = v + '%';
  e.target.style.setProperty('--fill', v + '%');
  state.settings.strength = v;
  chrome.runtime.sendMessage({ type: 'MO_SET_STRENGTH', value: v }).catch(() => {});
});

$('protectToggle').addEventListener('click', () => {
  state.settings.protect = !state.settings.protect;
  render();
  chrome.runtime.sendMessage({ type: 'MO_SET_PROTECT', value: state.settings.protect }).catch(() => {});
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

(async function boot() {
  const stored = await chrome.storage.local.get(['mo_lang']).catch(() => ({}));
  lang = stored && stored.mo_lang === 'en' ? 'en' : 'ar';
  applyLang();
  await refresh();
  drawViz(null);
})();
