import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
const server = http.createServer((req, res) => {
  const f = req.url === '/page-bridge.js' ? '/tmp/build/wtest/page-bridge.js' : '/tmp/build/wtest/page.html';
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'application/javascript' : 'text/html' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(8799, '127.0.0.1', r));
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: false,
  args: ['--no-sandbox','--disable-setuid-sandbox','--disable-gpu','--autoplay-policy=no-user-gesture-required','--no-first-run'] });
const page = await browser.newPage();
page.on('console', (m) => console.log('console:', m.text().slice(0, 200)));
page.on('pageerror', (e) => console.log('pageerror:', e.message.slice(0, 200)));
await page.goto('http://127.0.0.1:8799/page.html');
await new Promise((r) => setTimeout(r, 4000));
console.log(JSON.stringify(await page.evaluate(() => window.__res), null, 2));
await browser.close(); server.close();
