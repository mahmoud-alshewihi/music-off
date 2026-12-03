// One site, one mode: does the page play, does the tap attach, do frames flow, does the popup open.
// Usage: URL=... MODE=on|off OUT=... SECONDS=14 node test/real/site-check.mjs
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
const EXT = '/tmp/build/music-off';
const URL_ = process.env.URL, OUT = process.env.OUT || '/tmp/build/rec-site.wav';
const MODE = process.env.MODE || 'on', SECONDS = Number(process.env.SECONDS || 14);
const STRENGTH = Number(process.env.STRENGTH || 50);

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: [EXT],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,900', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: null
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
await new Promise((r) => setTimeout(r, 1500));
for (let i = 0; i < 6; i++) {
  await worker.evaluate(async (on, s) => { await chrome.storage.local.set({ mo_enabled: on, mo_strength: s }); }, MODE === 'on', STRENGTH);
  const now = await worker.evaluate(async () => (await chrome.storage.local.get(['mo_strength'])).mo_strength);
  if (now === STRENGTH) break;
  await new Promise((r) => setTimeout(r, 600));
}
const page = await browser.newPage();
await page.bringToFront();
await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 2500));

// Play whatever the page has: unmute, then a real click on the largest media element, then play().
const box = await page.evaluate(() => {
  const els = Array.from(document.querySelectorAll('video, audio'));
  els.forEach((e) => { try { e.muted = false; e.volume = 1; } catch (_) {} });
  let best = null, area = 0;
  for (const e of els) { const r = e.getBoundingClientRect(); const a = r.width * r.height; if (a > area) { area = a; best = e; } }
  if (!best) return null;
  const r = best.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
}).catch(() => null);
if (box && box.w > 20) { await page.mouse.click(box.x, box.y).catch(() => {}); }
await page.evaluate(() => { for (const e of document.querySelectorAll('video, audio')) { try { e.muted = false; if (e.paused) e.play().catch(() => {}); } catch (_) {} } }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));

const playing = await page.evaluate(() => Array.from(document.querySelectorAll('video, audio')).map((e) => ({ tag: e.tagName, paused: e.paused, muted: e.muted, t: Math.round(e.currentTime * 10) / 10, ready: e.readyState, src: String(e.currentSrc).slice(0, 40) }))).catch(() => []);

const rec = spawn('parecord', ['--device=auto_null.monitor', '--format=s16le', '--rate=48000', '--channels=2', '--file-format=wav', OUT], { stdio: ['ignore', 'ignore', 'pipe'] });
await new Promise((r) => setTimeout(r, SECONDS * 1000));
rec.kill('SIGINT');
await new Promise((r) => setTimeout(r, 500));

const diag = await worker.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((t) => /^https?:/.test(t.url || '') && !(t.url || '').includes('chrome-extension'));
  if (!tab) return { err: 'no tab' };
  try { return await chrome.tabs.sendMessage(tab.id, { type: 'MO_PAGE_QUERY' }); } catch (e) { return { err: String(e && e.message) }; }
});
const mix = await worker.evaluate(async () => { try { return await chrome.runtime.sendMessage({ type: 'MO_ENGINE_MIX_QUERY' }); } catch (e) { return { err: String(e) }; } });
let popup = null;
try {
  const tab = await browser.newPage();
  const extId = new URL(swTarget.url()).host;
  await tab.goto('chrome-extension://' + extId + '/popup.html', { waitUntil: 'load' });
  await new Promise((r) => setTimeout(r, 800));
  popup = await tab.evaluate(() => ({ status: (document.getElementById('status') || {}).textContent || '', err: (document.getElementById('error') || {}).textContent || '', strength: (document.getElementById('strengthValue') || {}).textContent || '' }));
  await tab.close();
} catch (err) { popup = { error: String(err) }; }

console.log(JSON.stringify({ url: URL_, mode: MODE, strength: STRENGTH, playing, diag: diag && { frames: diag.frames, played: diag.played, underruns: diag.underruns, attach: diag.attach, direct: diag.direct, error: diag.error, strength: diag.strength }, mix: mix && { pageMix: mix.pageMix }, popup }, null, 1));
await browser.close();
