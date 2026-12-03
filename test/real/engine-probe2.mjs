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
const out = await worker.evaluate(async (frames) => {
  const r = { create: '', frames: {}, errors: [] };
  r.create = await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'audio' }).then(() => 'ok').catch((e) => 'err:' + e.message);
  await new Promise((res) => setTimeout(res, 1500));
  const ask = (m) => new Promise((res) => {
    let done = false;
    chrome.runtime.sendMessage(m, (resp) => {
      if (done) return; done = true;
      if (chrome.runtime.lastError) return res({ ok: false, error: 'lastError:' + chrome.runtime.lastError.message });
      res(resp === undefined ? { ok: false, error: 'undefined response' } : resp);
    });
    setTimeout(() => { if (!done) { done = true; res({ ok: false, error: 'timeout' }); } }, 5000);
  });
  for (const name of ['music', 'speech']) {
    const levels = [];
    const t0 = performance.now();
    for (const f of frames[name]) {
      const res = await ask({ type: 'MO_ENGINE_PAGE_FRAME', tabId: 7, frame: new Float32Array(f), settings: { strength: 100, gate: false, protect: false } });
      if (!res.ok) { r.errors.push(name + ':' + res.error); continue; }
      const arr = Array.from(res.frame || []);
      let s = 0; for (const v of arr) s += v * v;
      levels.push(Math.sqrt(s / (arr.length || 1)));
    }
    r.frames[name] = { levels: levels.map((v) => Number(v.toFixed(5))), ms: Number(((performance.now() - t0) / frames[name].length).toFixed(2)) };
  }
  return r;
}, frames);
const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
console.log(JSON.stringify({
  create: out.create, errors: out.errors.slice(0, 4),
  music: { in: +rms(frames.music[0]).toFixed(5), out: out.frames.music.levels.slice(-6), ms: out.frames.music.ms },
  speech: { in: +rms(frames.speech[0]).toFixed(5), out: out.frames.speech.levels.slice(-6), ms: out.frames.speech.ms }
}, null, 2));
await browser.close();
