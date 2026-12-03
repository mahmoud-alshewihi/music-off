// Real-browser audio test: does the extension actually change what reaches the speakers?
// Usage: MODE=baseline|click|nofallback|loose OUT=/tmp/rec.wav node test/real/audio-local.mjs
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const EXT = process.env.EXT || '/tmp/build/music-off';
const MODE = process.env.MODE || 'baseline';
const OUT = process.env.OUT || '/tmp/build/rec-' + MODE + '.wav';
const CLIP = process.env.CLIP || '/tmp/build/clip/clip.mp4';
const PORT = Number(process.env.PORT || 8731);

// ---- tiny static server ----------------------------------------------------
const page_html = `<!doctype html><html><head><meta charset="utf-8"><title>clip</title>
<style>html,body{margin:0;background:#101820;color:#eee;font:14px sans-serif}video{width:480px;height:270px;display:block}</style>
</head><body>
<video id="v" src="/clip.mp4" autoplay loop playsinline muted></video>
<button id="b" style="width:200px;height:40px">unmute</button>
<script>
  const v = document.getElementById('v');
  window.__state = { clicks: 0, playing: false };
  document.getElementById('b').addEventListener('click', () => { v.muted = false; v.volume = 1; v.play().catch(()=>{}); window.__state.clicks++; });
  v.addEventListener('playing', () => { window.__state.playing = true; });
  if (location.search.includes('unmuted')) { v.muted = false; }
</script></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/clip.mp4')) {
    const stat = fs.statSync(CLIP);
    const range = req.headers.range;
    if (range) {
      const [s, e] = range.replace(/bytes=/, '').split('-');
      const start = parseInt(s, 10);
      const end = e ? parseInt(e, 10) : stat.size - 1;
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Type': 'video/mp4' });
      fs.createReadStream(CLIP, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
      fs.createReadStream(CLIP).pipe(res);
    }
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page_html);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

// ---- launch ---------------------------------------------------------------
const args = ['--no-sandbox', '--disable-setuid-sandbox', '--no-first-run', '--no-default-browser-check',
  '--window-size=900,700', '--disable-gpu', '--disable-dev-shm-usage',
  '--autoplay-policy=' + (MODE === 'baseline' || MODE === 'loose' ? 'no-user-gesture-required' : 'document-user-activation-required')];
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: [EXT], args, defaultViewport: null
});

const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();

const wantEnabled = MODE !== 'baseline';
await worker.evaluate(async (on) => {
  await chrome.storage.local.set({ mo_enabled: on, mo_strength: 100, mo_gate: true, mo_protect: false });
}, wantEnabled);

const page = await browser.newPage();
await page.bringToFront();
await page.goto(`http://127.0.0.1:${PORT}/${MODE === 'baseline' || MODE === 'loose' ? '?unmuted=1' : ''}`, { waitUntil: 'load' });

// ---- record what actually reaches the audio output ------------------------
const rec = spawn('parecord', ['--device=auto_null.monitor', '--format=s16le', '--rate=48000', '--channels=2', '--file-format=wav', OUT], { stdio: ['ignore', 'ignore', 'pipe'] });
let recErr = '';
rec.stderr.on('data', (d) => { recErr += d.toString(); });
await new Promise((r) => setTimeout(r, 700));

// A real click through CDP: this is genuine user activation, not a synthetic event.
if (MODE === 'click') {
  const box = await page.evaluate(() => { const b = document.getElementById('b'); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.click(box.x, box.y);
}

const muteAt = Number(process.env.MUTE_AT || 0);
if (muteAt) {
  setTimeout(() => { page.evaluate(() => { const v = document.getElementById('v'); v.muted = true; }).catch(() => {}); }, muteAt);
}
const bgAt = Number(process.env.BG_AT || 0);
if (bgAt) {
  setTimeout(() => {
    (async () => {
      const other = await browser.newPage();
      await other.goto('data:text/html,<title>other tab</title><h1>other tab</h1>');
      await other.bringToFront();
    })().catch(() => {});
  }, bgAt);
}
await new Promise((r) => setTimeout(r, 24000));
rec.kill('SIGINT');
await new Promise((r) => setTimeout(r, 600));

// ---- what the extension thinks it is doing -------------------------------
const diag = await worker.evaluate(async () => {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((t) => (t.url || '').includes('127.0.0.1'));
  if (!tab) return { err: 'no tab' };
  try {
    const r = await chrome.tabs.sendMessage(tab.id, { type: 'MO_PAGE_QUERY' });
    return r;
  } catch (e) { return { err: String(e && e.message) }; }
});
const captured = await worker.evaluate(async () => {
  try { const t = await chrome.tabCapture.getCapturedTabs(); return t.map((x) => ({ tabId: x.tabId, status: x.status })); } catch (e) { return 'err:' + e.message; }
});
const pageState = await page.evaluate(() => ({ ...window.__state, muted: document.getElementById('v').muted, paused: document.getElementById('v').paused, t: document.getElementById('v').currentTime }));

console.log(JSON.stringify({ mode: MODE, enabled: wantEnabled, out: OUT, recErr: recErr.slice(0, 300), diag, capturedTabs: captured, pageState }, null, 2));
await browser.close();
server.close();
