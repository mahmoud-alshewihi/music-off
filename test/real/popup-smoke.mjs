// Loads the unpacked extension in a real Chromium and checks that the popup actually renders.
import puppeteer from 'puppeteer-core';

const EXT = process.env.EXT || '/tmp/build/music-off';
const SHOT = process.env.SHOT || '/downloads/popup-smoke.png';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: false,
  enableExtensions: [EXT],
  args: [
    '--no-sandbox', '--disable-setuid-sandbox',
    '--no-first-run', '--no-default-browser-check', '--window-size=1280,900',
    '--autoplay-policy=no-user-gesture-required'
  ],
  defaultViewport: null
});

const log = [];
browser.on('targetcreated', (t) => log.push('target+ ' + t.type() + ' ' + t.url().slice(0, 90)));

let sw = browser.targets().find((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'));
if (!sw) {
  sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 }).catch(() => null);
}
if (!sw) {
  console.log(JSON.stringify({ ok: false, stage: 'service-worker', targets: browser.targets().map(t => [t.type(), t.url().slice(0, 100)]) }, null, 2));
  await browser.close();
  process.exit(1);
}
const extId = new URL(sw.url()).host;
const worker = await sw.worker();

const swErrors = [];
worker.on('console', (m) => swErrors.push('console:' + m.type() + ':' + m.text().slice(0, 300)));
// Ask the worker for its own view of things.
const swInfo = await worker.evaluate(async () => {
  const out = { hasChrome: typeof chrome !== 'undefined', manifest: null, storage: null, err: '' };
  try { out.manifest = chrome.runtime.getManifest().version; } catch (e) { out.err += 'manifest:' + e.message; }
  try { out.storage = await chrome.storage.local.get(null); } catch (e) { out.err += ' storage:' + e.message; }
  return out;
});

// 0. Read the extensions page: load errors show up there, not in the popup.
const exPage = await browser.newPage();
await exPage.goto('chrome://extensions', { waitUntil: 'domcontentloaded' }).catch(() => {});
await new Promise((r) => setTimeout(r, 1500));
const exInfo = await exPage.evaluate(() => {
  const mgr = document.querySelector('extensions-manager');
  const list = mgr && mgr.shadowRoot && mgr.shadowRoot.querySelector('extensions-item-list');
  const items = list && list.shadowRoot ? [...list.shadowRoot.querySelectorAll('extensions-item')] : [];
  return items.map((it) => {
    const d = it.shadowRoot ? it.shadowRoot.querySelector('#name') : null;
    const errs = it.shadowRoot ? it.shadowRoot.querySelector('#errors-button') : null;
    return { name: d ? d.textContent.trim() : '?', id: it.getAttribute('id'), errors: errs ? errs.textContent.trim() : '' };
  });
});
await exPage.close();

// 1. Open the popup document as a tab.
const popupUrl = `chrome-extension://${extId}/popup.html`;
const page = await browser.newPage();
const pageErrors = [];
const pageConsole = [];
page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e)));
page.on('console', (m) => pageConsole.push(m.type() + ': ' + m.text().slice(0, 300)));
page.on('requestfailed', (r) => pageErrors.push('requestfailed ' + r.url() + ' ' + (r.failure() && r.failure().errorText)));
await page.goto(popupUrl, { waitUntil: 'load', timeout: 15000 }).catch((e) => pageErrors.push('goto: ' + e.message));
await new Promise((r) => setTimeout(r, 1500));

const dom = await page.evaluate(() => {
  const g = (id) => document.getElementById(id);
  const body = document.body;
  return {
    title: document.title,
    bodyText: (body.innerText || '').slice(0, 200),
    scrollH: body.scrollHeight, scrollW: body.scrollWidth,
    status: g('status') ? g('status').textContent : null,
    power: g('powerBtn') ? g('powerBtn').textContent : null,
    build: g('buildInfo') ? g('buildInfo').textContent : null,
    diag: g('diag') ? g('diag').textContent : null,
    hasStyles: [...document.styleSheets].map((s) => { try { return (s.href || 'inline') + ':' + s.cssRules.length; } catch (e) { return (s.href || 'inline') + ':blocked'; } })
  };
});
await page.screenshot({ path: SHOT, fullPage: true });

// 2. Try to open the real action popup from the service worker.
let popupOpen = { tried: false, opened: false, err: '' };
try {
  const before = new Set(browser.targets().map((t) => t.url()));
  popupOpen.tried = true;
  popupOpen.res = await worker.evaluate(async () => {
    try { await chrome.action.openPopup(); return 'ok'; } catch (e) { return 'err:' + (e && e.message); }
  });
  await new Promise((r) => setTimeout(r, 1200));
  const added = browser.targets().filter((t) => !before.has(t.url()));
  popupOpen.added = added.map((t) => t.type() + ' ' + t.url().slice(0, 100));
  popupOpen.opened = added.some((t) => t.url().includes('popup.html'));
} catch (e) {
  popupOpen.err = String(e && e.message || e);
}

console.log(JSON.stringify({
  ok: pageErrors.length === 0 && dom.scrollH > 100,
  extId, exInfo, swInfo, swErrors, pageErrors, pageConsole, dom, popupOpen,
  targets: browser.targets().map((t) => t.type() + ' ' + t.url().slice(0, 90)),
  log
}, null, 2));

await browser.close();
