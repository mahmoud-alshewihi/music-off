import puppeteer from 'puppeteer-core';
const EXT = '/tmp/build/music-off';
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: [EXT],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-gpu'], defaultViewport: null
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
const r = await worker.evaluate(async () => {
  const out = {};
  out.before = await chrome.offscreen.hasDocument().catch((e) => 'err:' + e.message);
  out.create = await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'audio processing' }).then(() => 'ok').catch((e) => 'err:' + e.message);
  out.after = await chrome.offscreen.hasDocument().catch((e) => 'err:' + e.message);
  await new Promise((r) => setTimeout(r, 1500));
  const ask = (m) => new Promise((res) => {
    chrome.runtime.sendMessage(m, (resp) => res({ resp: resp === undefined ? null : resp, lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null }));
    setTimeout(() => res({ resp: 'TIMEOUT', lastError: null }), 3000);
  });
  out.frame = await ask({ type: 'MO_ENGINE_PAGE_FRAME', tabId: 1, frame: new Float32Array(960) });
  out.settings = await ask({ type: 'MO_ENGINE_PAGE_SETTINGS', tabId: 1, settings: { strength: 100 } });
  return out;
});
console.log(JSON.stringify(r, null, 2));
await browser.close();
