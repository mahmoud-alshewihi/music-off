// Same redirect, but the AudioContext is built in an isolated world (what a content script has).
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const CLIP = '/tmp/build/clip/clip.mp4';
const PORT = 8742;
const html = `<!doctype html><html><body><video id="v" src="/clip.mp4" autoplay loop playsinline></video></body></html>`;
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/clip.mp4')) {
    const stat = fs.statSync(CLIP);
    res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
    return fs.createReadStream(CLIP).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: false,
  args: ['--no-sandbox','--disable-setuid-sandbox','--disable-gpu','--autoplay-policy=no-user-gesture-required','--no-first-run'] });
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' });
const rec = spawn('parecord', ['--device=auto_null.monitor', '--format=s16le', '--rate=48000', '--channels=2', '--file-format=wav', '/tmp/build/rec-isolated.wav']);
await new Promise((r) => setTimeout(r, 5000));
const cdp = await page.createCDPSession();
const { frameTree } = await cdp.send('Page.getFrameTree');
const world = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'mo-test' });
const res = await cdp.send('Runtime.evaluate', {
  contextId: world.executionContextId, awaitPromise: true, returnByValue: true,
  expression: `(async () => {
    try {
      const ctx = new AudioContext({ sampleRate: 48000 });
      const src = ctx.createMediaElementSource(document.getElementById('v'));
      const g = ctx.createGain(); g.gain.value = 0;
      src.connect(g); g.connect(ctx.destination);
      return 'ok ' + ctx.state;
    } catch (e) { return 'error ' + e.message; }
  })()`
});
await new Promise((r) => setTimeout(r, 8000));
rec.kill('SIGINT');
await new Promise((r) => setTimeout(r, 500));
console.log('isolated world result:', res.result && res.result.value);
await browser.close(); server.close();
