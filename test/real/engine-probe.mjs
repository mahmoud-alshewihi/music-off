// Asks the extension's own offscreen engine to process known frames, inside the real browser.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const EXT = '/tmp/build/music-off';
const frames = JSON.parse(fs.readFileSync('/tmp/build/frames.json', 'utf8'));
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: [EXT],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-gpu'], defaultViewport: null
});
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
await worker.evaluate(async () => { await chrome.storage.local.set({ mo_enabled: true, mo_strength: 100, mo_gate: true, mo_protect: false }); });
// Give the offscreen document time to exist.
await worker.evaluate(async () => {
  try { await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'audio' }); } catch (e) {}
});

await new Promise((r) => setTimeout(r, 2000));
const probe = async (name) => worker.evaluate(async (frames) => {
  const send = (frame) => new Promise((res) => {
    const t = setTimeout(() => res({ ok: false, error: 'timeout' }), 4000);
    chrome.runtime.sendMessage({ type: 'MO_ENGINE_PAGE_FRAME', tabId: 4242, frame: new Float32Array(frame), settings: { strength: 100, gate: true, protect: false } }, (r) => { clearTimeout(t); res(r || { ok: false, error: 'no answer' }); });
  });
  const levels = [];
  let errs = 0;
  const t0 = performance.now();
  for (const f of frames) {
    const r = await send(f);
    if (!r.ok) { errs++; (globalThis.__e = globalThis.__e || {})[r.error] = (globalThis.__e[r.error]||0)+1; continue; }
    const out = Array.from(r.frame);
    let s = 0; for (const v of out) s += v * v;
    levels.push(Math.sqrt(s / out.length));
  }
  const ms = (performance.now() - t0) / frames.length;
  return { errs, errors: globalThis.__e || {}, roundTripMs: Number(ms.toFixed(2)), levels: levels.map((v) => Number(v.toFixed(5))) };
}, frames[name]);

const music = await probe('music');
const speech = await probe('speech');
const db = (a, b) => 20 * Math.log10((a + 1e-12) / (b + 1e-12));
const inMusic = Math.sqrt(frames.music[0].reduce((s, v) => s + v * v, 0) / frames.music[0].length);
const inSpeech = Math.sqrt(frames.speech[0].reduce((s, v) => s + v * v, 0) / frames.speech[0].length);
console.log(JSON.stringify({
  inMusic: +inMusic.toFixed(5), inSpeech: +inSpeech.toFixed(5),
  musicOut: music.levels.slice(-8), speechOut: speech.levels.slice(-8), musicErrs: music.errs, speechErrs: speech.errs, musicErrors: music.errors, roundTripMs: music.roundTripMs,
  musicDropDb: +db(music.levels.slice(-8).reduce((a, b) => a + b, 0) / 8, inMusic).toFixed(1),
  speechChangeDb: +db(speech.levels.slice(-8).reduce((a, b) => a + b, 0) / 8, inSpeech).toFixed(1)
}, null, 2));
await browser.close();
