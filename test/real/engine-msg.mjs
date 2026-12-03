// Sends one synthetic frame through the real service worker -> offscreen document path.
import puppeteer from 'puppeteer-core';
const EXT = '/tmp/build/music-off';
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: [EXT],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check'], defaultViewport: null
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
const out = await worker.evaluate(async () => {
  const has = await chrome.offscreen.hasDocument();
  if (!has) await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'probe' });
  const frame = new Array(1024).fill(0.01);
  const tries = [];
  for (let i = 0; i < 8; i++) {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'MO_ENGINE_PAGE_FRAME', tabId: 1, frame: frame });
      tries.push({ i, ok: !!(res && res.ok), err: (res && res.error) || null, got: !!(res && res.frame), len: res && res.frame && res.frame.length });
      if (res && res.ok) break;
    } catch (err) {
      tries.push({ i, threw: String((err && err.message) || err) });
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return tries;
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
