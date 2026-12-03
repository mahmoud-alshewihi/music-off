import puppeteer from 'puppeteer-core';
import http from 'node:http';
const PORT = 8744;
const html = `<!doctype html><video id="v" src="/clip.mp4" autoplay loop playsinline muted></video>
<script>document.getElementById('v').addEventListener('playing',()=>{});</script>`;
const fs = await import('node:fs');
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/clip.mp4')) { const st = fs.statSync('/tmp/build/clip/clip.mp4'); res.writeHead(200, { 'Content-Length': st.size, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' }); fs.createReadStream('/tmp/build/clip/clip.mp4').pipe(res); return; }
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: ['/tmp/build/music-off'], args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--no-first-run'], defaultViewport: null });
const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
const worker = await swTarget.worker();
await worker.evaluate(async () => { await chrome.storage.local.set({ mo_enabled: true }); });
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${PORT}/?unmuted=1`, { waitUntil: 'load' });
await page.evaluate(() => { const v = document.getElementById('v'); v.muted = false; v.play().catch(() => {}); });
await new Promise((r) => setTimeout(r, 9000));
const ports = await worker.evaluate(() => self.__moPorts || null);
const diag = await page.evaluate(() => (window.__musicOffDiag && window.__musicOffDiag()) || null);
console.log(JSON.stringify({ ports, diag: diag && { direct: diag.direct, played: diag.played, frames: diag.frames, error: diag.error, timings: diag.timings } }, null, 1));
await browser.close(); server.close();
