import puppeteer from 'puppeteer-core';
const EXT = '/tmp/build/music-off';
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: [EXT],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-gpu'], defaultViewport: null
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
await worker.evaluate(async () => { await chrome.storage.local.set({ mo_enabled: true }); });

const created = await worker.evaluate(async () => {
  try { const ok = await chrome.offscreen.hasDocument(); return { has: ok }; } catch (e) { return { err: String(e && e.message) }; }
});
const made = await worker.evaluate(async () => {
  try { await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'audio processing' }); return 'created'; } catch (e) { return 'err:' + (e && e.message); }
});
await new Promise((r) => setTimeout(r, 2000));

const targets = browser.targets().map((t) => t.type() + ' ' + t.url().slice(0, 100));
const off = browser.targets().find((t) => t.url().includes('offscreen.html'));
let info = { found: !!off };
if (off) {
  const cdp = await off.createCDPSession();
  const logs = [];
  cdp.on('Runtime.consoleAPICalled', (e) => logs.push(e.type + ': ' + e.args.map((a) => a.value || a.description || '').join(' ').slice(0, 200)));
  cdp.on('Runtime.exceptionThrown', (e) => logs.push('EXCEPTION: ' + (e.exceptionDetails.exception && e.exceptionDetails.exception.description || e.exceptionDetails.text || '').slice(0, 400)));
  await cdp.send('Runtime.enable');
  await new Promise((r) => setTimeout(r, 500));
  const evalRes = await cdp.send('Runtime.evaluate', {
    expression: `JSON.stringify({ ready: document.readyState, hasListener: !!(chrome.runtime.onMessage && chrome.runtime.onMessage.hasListeners && chrome.runtime.onMessage.hasListeners()), scripts: [...document.scripts].map(s=>s.src) })`,
    returnByValue: true, awaitPromise: false
  }).catch((e) => ({ err: String(e) }));
  info = { found: true, eval: evalRes.result && evalRes.result.value, logs };
}
console.log(JSON.stringify({ created, made, info, targets }, null, 2));
await browser.close();
