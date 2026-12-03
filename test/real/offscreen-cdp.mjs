import puppeteer from 'puppeteer-core';
const EXT = '/tmp/build/music-off';
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: [EXT],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-gpu'], defaultViewport: null
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
await worker.evaluate(async () => { await chrome.storage.local.set({ mo_enabled: true }); });
await worker.evaluate(async () => { try { await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'audio' }); } catch (e) {} });
await new Promise((r) => setTimeout(r, 2000));

const bs = await browser.target().createCDPSession();
const { targetInfos } = await bs.send('Target.getTargets');
const off = targetInfos.find((t) => (t.url || '').includes('offscreen.html'));
const out = { targetInfos: targetInfos.map((t) => t.type + ' ' + (t.url || '').slice(0, 90)) };
if (off) {
  const { sessionId } = await bs.send('Target.attachToTarget', { targetId: off.targetId, flatten: true });
  const logs = [];
  bs.on('Runtime.consoleAPICalled', (e) => { if (e.sessionId === sessionId) logs.push(e.type + ': ' + e.args.map((a) => a.value || a.description || '').join(' ').slice(0, 300)); });
  bs.on('Runtime.exceptionThrown', (e) => { if (e.sessionId === sessionId) logs.push('EXCEPTION: ' + ((e.exceptionDetails.exception && e.exceptionDetails.exception.description) || e.exceptionDetails.text || '').slice(0, 600)); });
  await bs.send('Runtime.enable', {}, sessionId);
  await new Promise((r) => setTimeout(r, 1200));
  const ev = await bs.send('Runtime.evaluate', { expression: `JSON.stringify({ready:document.readyState, hasListener: chrome.runtime.onMessage.hasListeners(), title: document.title})`, returnByValue: true }, sessionId).catch((e) => ({ err: String(e) }));
  out.off = { eval: ev.result && ev.result.value, logs };
}
console.log(JSON.stringify(out, null, 2));
await browser.close();
