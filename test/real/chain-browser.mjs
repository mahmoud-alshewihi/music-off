import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const frames = JSON.parse(fs.readFileSync('/tmp/build/frames.json', 'utf8'));
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: ['/tmp/build/music-off'],
  args: ['--no-sandbox','--disable-setuid-sandbox','--no-first-run','--disable-gpu'], defaultViewport: null });
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
const out = await worker.evaluate(async (frames) => {
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'audio' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  const ask = (m) => new Promise((res) => { chrome.runtime.sendMessage(m, (r) => res(r || { ok: false, error: chrome.runtime.lastError && chrome.runtime.lastError.message })); setTimeout(() => res({ ok: false, error: 'timeout' }), 8000); });
  return { music: await ask({ type: 'MO_DEBUG_CHAIN', frame: frames.music[0] }), speech: await ask({ type: 'MO_DEBUG_CHAIN', frame: frames.speech[0] }) };
}, frames);
console.log(JSON.stringify(out, null, 2));
await browser.close();
