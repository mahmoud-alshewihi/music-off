// Loads engine.js inside the real offscreen document and measures it there.
import puppeteer from 'puppeteer-core';

const EXT = process.env.EXT || '/tmp/build/music-off';
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: false,
  enableExtensions: [EXT],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: null
});

const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
const extId = new URL(swTarget.url()).host;
await worker.evaluate(async () => {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'probe' });
  }
});
await new Promise((r) => setTimeout(r, 1500));

const page = await browser.newPage();
await page.goto('chrome-extension://' + extId + '/offscreen.html', { waitUntil: 'load' });
const logs = [];
page.on('console', (m) => logs.push(m.type() + ': ' + m.text()));
page.on('pageerror', (e) => logs.push('pageerror: ' + e.message));

const result = await page.evaluate(async () => {
  try {
    const mod = await import('./engine.js');
    const t0 = performance.now();
    const shared = await mod.loadShared();
    const loadMs = performance.now() - t0;
    const engine = shared.fork();
    const input = new Float32Array(mod.FRAME * mod.CHANNELS);
    const out = new Float32Array(mod.FRAME * mod.CHANNELS);
    for (let i = 0; i < input.length; i++) input[i] = Math.sin(i * 0.05) * 0.2;
    for (let k = 0; k < 5; k++) await engine.process(input, out);   // warmup
    const t1 = performance.now();
    const N = 200;
    for (let k = 0; k < N; k++) await engine.process(input, out);
    const ms = (performance.now() - t1) / N;
    const budget = (mod.FRAME / 48000) * 1000;
    return { ok: true, loadMs: Math.round(loadMs), msPerFrame: Math.round(ms * 100) / 100, budgetMs: Math.round(budget * 100) / 100, rtf: Math.round((ms / budget) * 1000) / 1000, outRms: Math.sqrt(out.reduce((a, v) => a + v * v, 0) / out.length), ua: navigator.userAgent };
  } catch (err) {
    return { ok: false, error: (err && err.stack) || String(err) };
  }
});
console.log(JSON.stringify(result, null, 2));
console.log('logs:', JSON.stringify(logs.slice(0, 12), null, 1));
await browser.close();
