// Compares what the page's own world and the extension's isolated world see on the same element.
import puppeteer from 'puppeteer-core';
const URL_ = process.env.URL;

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: ['/tmp/build/music-off'],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--window-size=1200,900'],
  defaultViewport: null
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
await worker.evaluate(async () => { await chrome.storage.local.set({ mo_enabled: false }); });   // probe only, no extension graph

const page = await browser.newPage();
await page.bringToFront();
await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 3500));
await page.evaluate(() => { for (const el of document.querySelectorAll('video,audio')) { el.muted = false; el.volume = 1; } }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));

const frames = page.frames().map((f) => f.url().slice(0, 80));

const main = await page.evaluate(() => {
  const els = Array.from(document.querySelectorAll('video, audio'));
  return els.map((el, i) => {
    el.setAttribute('data-mo-probe', 'p' + i);
    const root = el.getRootNode ? el.getRootNode() : null;
    return {
      marker: 'p' + i,
      tag: el.tagName,
      rootNode: root ? root.nodeName : null,
      inShadow: !!(root && root.host),
      currentSrc: String(el.currentSrc || '').slice(0, 50),
      srcAttr: String(el.src || '').slice(0, 50),
      srcObject: el.srcObject ? Object.prototype.toString.call(el.srcObject) : null,
      tracks: el.srcObject && el.srcObject.getAudioTracks ? el.srcObject.getAudioTracks().length : -1,
      paused: el.paused,
      readyState: el.readyState,
      muted: el.muted
    };
  });
});

const iso = await worker.evaluate(async (marker) => {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((t) => /^https?:/.test(t.url || '') && !(t.url || '').includes('chrome-extension'));
  if (!tab) return { err: 'no tab' };
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'ISOLATED',
    func: () => {
      const els = Array.from(document.querySelectorAll('video, audio'));
      const out = els.map((el) => ({
        tag: el.tagName,
        marker: el.getAttribute('data-mo-probe'),
        sameNode: el.hasAttribute('data-mo-probe'),
        currentSrc: String(el.currentSrc || '').slice(0, 50),
        srcAttr: String(el.src || '').slice(0, 50),
        srcObject: el.srcObject ? Object.prototype.toString.call(el.srcObject) : null,
        tracks: el.srcObject && el.srcObject.getAudioTracks ? el.srcObject.getAudioTracks().length : -1,
        paused: el.paused,
        readyState: el.readyState,
        muted: el.muted
      }));
      // Does taking the element into a graph work from this world at all?
      let takeOver = null;
      try {
        const el = els[0];
        const ctx = new AudioContext();
        const node = ctx.createMediaElementSource(el);
        takeOver = { ok: true, state: ctx.state, node: node && node.constructor && node.constructor.name };
        ctx.close().catch(() => {});
      } catch (err) {
        takeOver = { ok: false, err: String(err && err.message) };
      }
      return { count: els.length, els: out, takeOver, hasChromeRuntime: typeof chrome !== 'undefined' && !!chrome.runtime };
    }
  });
  return res && res.result;
}, 'p0');

console.log(JSON.stringify({ url: URL_, frames, main, iso }, null, 1));
await browser.close();
