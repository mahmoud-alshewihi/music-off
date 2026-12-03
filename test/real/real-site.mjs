// Runs the extension against a real site and records what reaches the device output.
// Usage: URL=https://... OUT=/tmp/rec.wav MODE=on|off node test/real/real-site.mjs
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';

const EXT = '/tmp/build/music-off';
const URL_ = process.env.URL;
const OUT = process.env.OUT || '/tmp/build/rec-site.wav';
const MODE = process.env.MODE || 'on';
const SECONDS = Number(process.env.SECONDS || 22);

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: false,
  enableExtensions: [EXT],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check',
    '--window-size=1200,900', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: null
});

const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
const STRENGTH = Number(process.env.STRENGTH || 50);
await new Promise((r) => setTimeout(r, 1500));
for (let i = 0; i < 6; i++) {
  await worker.evaluate(async (on, strength) => {
    await chrome.storage.local.set({ mo_enabled: on, mo_strength: strength });
  }, MODE === 'on', STRENGTH);
  const now = await worker.evaluate(async () => (await chrome.storage.local.get(['mo_strength'])).mo_strength);
  if (now === STRENGTH) break;
  await new Promise((r) => setTimeout(r, 700));
}

const page = await browser.newPage();
await page.bringToFront();
await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => ({ err: String(e) }));
await new Promise((r) => setTimeout(r, 2500));
// Facebook autoplays muted: turn the sound on before anything is measured.
await page.evaluate(() => {
  for (const el of document.querySelectorAll('video, audio')) { el.muted = false; el.volume = 1; }
}).catch(() => {});
// Sound first: these players autoplay muted. Try their own mute control, then fall back to the
// element, and make sure playback is actually running before anything is measured.
try {
  const muteBtn = await page.$('[aria-label*="ute"], [aria-label*="\u0645\u0643\u062a\u0648\u0645"], [data-testid*="mute"]');
  if (muteBtn) await muteBtn.click().catch(() => {});
} catch (_) {}
await page.evaluate(() => {
  for (const el of document.querySelectorAll('video, audio')) {
    el.muted = false;
    el.volume = 1;
    if (el.paused && el.play) el.play().catch(() => {});
  }
}).catch(() => {});
await new Promise((r) => setTimeout(r, 1200));
const playing = await page.evaluate(() => Array.from(document.querySelectorAll('video, audio')).map((el) => ({ paused: el.paused, muted: el.muted, t: el.currentTime }))).catch(() => []);
if (playing.length && playing.every((v) => v.paused)) {
  try {
    const box = await page.evaluate(() => {
      const el = document.querySelector('video') || document.querySelector('body');
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    await page.mouse.click(box.x, box.y);
    await new Promise((r) => setTimeout(r, 800));
  } catch (_) {}
}
const preRecord = await page.evaluate(() => Array.from(document.querySelectorAll('video, audio')).map((el) => ({ paused: el.paused, muted: el.muted, t: Math.round(el.currentTime * 10) / 10 }))).catch(() => []);

const rec = spawn('parecord', ['--device=auto_null.monitor', '--format=s16le', '--rate=48000', '--channels=2', '--file-format=wav', OUT], { stdio: ['ignore', 'ignore', 'pipe'] });
let recErr = '';
rec.stderr.on('data', (d) => { recErr += d.toString(); });
await new Promise((r) => setTimeout(r, SECONDS * 1000));
rec.kill('SIGINT');
await new Promise((r) => setTimeout(r, 600));

const info = await page.evaluate(() => {
  const v = document.querySelector('video');
  return {
    url: location.href,
    title: document.title,
    video: v ? { paused: v.paused, muted: v.muted, t: Math.round(v.currentTime * 10) / 10, w: v.videoWidth } : null,
    mediaCount: document.querySelectorAll('video, audio').length,
    elements: Array.from(document.querySelectorAll('video, audio')).map((el) => ({
      tag: el.tagName,
      currentSrc: String(el.currentSrc || '').slice(0, 70),
      src: String(el.src || '').slice(0, 70),
      paused: el.paused,
      readyState: el.readyState,
      muted: el.muted,
      crossOrigin: el.crossOrigin
    }))
  };
});

const diag = await worker.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((t) => /^https?:/.test(t.url || '') && !(t.url || '').includes('chrome-extension'));
  if (!tab) return { err: 'no tab' };
  try {
    return await chrome.tabs.sendMessage(tab.id, { type: 'MO_PAGE_QUERY' });
  } catch (e) { return { err: String(e && e.message) }; }
});

const stored = await worker.evaluate(async () => {
  const v = await chrome.storage.local.get(null);
  return { mo_enabled: v.mo_enabled, mo_strength: v.mo_strength };
});

let mix = null;
try {
  mix = await worker.evaluate(async () => {
    try { return await chrome.runtime.sendMessage({ type: 'MO_ENGINE_MIX_QUERY' }); }
    catch (e) { return { err: String(e && e.message) }; }
  });
} catch (e) { mix = { err: String(e) }; }

let popup = null;
try {
  const tab = await browser.newPage();
  const extId = new URL(swTarget.url()).host;
  await tab.goto('chrome-extension://' + extId + '/popup.html', { waitUntil: 'load' });
  await new Promise((r) => setTimeout(r, 800));
  popup = await tab.evaluate(() => ({ status: (document.getElementById('status') || {}).textContent || '', err: (document.getElementById('error') || {}).textContent || '', power: (document.getElementById('powerBtn') || {}).textContent || '' }));
  await tab.close();
} catch (err) { popup = { error: String(err) }; }

console.log(JSON.stringify({ mode: MODE, strength: STRENGTH, stored, mix, preRecord, url: URL_, out: OUT, recErr: recErr.slice(0, 200), page: info, diag, popup }, null, 1));
await browser.close();
