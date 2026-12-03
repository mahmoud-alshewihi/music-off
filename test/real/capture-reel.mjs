// Captures the frames the page sends into the engine and the frames it gets back, on a real site.
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';

const URL_ = process.env.URL;
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: ['/tmp/build/music-off'],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--window-size=1200,900'],
  defaultViewport: null
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
await worker.evaluate(async () => { await chrome.storage.local.set({ mo_enabled: true }); });

const page = await browser.newPage();
await page.bringToFront();
await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 3500));
await page.evaluate(() => {
  for (const el of document.querySelectorAll('video, audio')) {
    el.muted = false; el.volume = 1;
    if (el.paused && el.play) el.play().catch(() => {});
  }
}).catch(() => {});
await new Promise((r) => setTimeout(r, 6000));

await worker.evaluate(async () => { await chrome.runtime.sendMessage({ type: 'MO_ENGINE_CAPTURE', start: true, max: 40 }); });
await new Promise((r) => setTimeout(r, 2500));
const captured = await worker.evaluate(async () => {
  const res = await chrome.runtime.sendMessage({ type: 'MO_ENGINE_CAPTURE_GET' });
  await chrome.runtime.sendMessage({ type: 'MO_ENGINE_CAPTURE', start: false });
  return res;
});
const diag = await worker.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((t) => /^https?:/.test(t.url || ''));
  try { return await chrome.tabs.sendMessage(tab.id, { type: 'MO_PAGE_QUERY' }); } catch (e) { return { err: String(e) }; }
});
const data = captured && captured.data;
const paths = captured && captured.paths;
if (data) {
  writeFileSync('/tmp/build/capture-reel.json', JSON.stringify(data));
  const rms = (frames) => { let s = 0, n = 0; for (const f of frames) for (const v of f) { s += v * v; n++; } return Math.sqrt(s / Math.max(1, n)); };
  console.log(JSON.stringify({ paths, frames: data.in.length, frameLen: data.in[0] && data.in[0].length, inRms: rms(data.in), outRms: rms(data.out), diagInRms: diag && diag.inRms, diagOutRms: diag && diag.outRms }, null, 1));
} else {
  console.log(JSON.stringify({ captured: captured && { ok: captured.ok, paths: captured.paths }, diag }, null, 1));
}
await browser.close();
