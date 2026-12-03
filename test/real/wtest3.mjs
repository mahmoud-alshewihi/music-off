import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
const server = http.createServer((req, res) => {
  const name = (req.url || '/').split('?')[0];
  const file = '/tmp/build/wtest' + (name === '/' ? '/bridge.html' : name);
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end('no'); }
  const js = file.endsWith('.js');
  res.writeHead(200, { 'Content-Type': js ? 'application/javascript' : 'text/html' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(8799, '127.0.0.1', r));
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: false,
  args: ['--no-sandbox','--disable-setuid-sandbox','--disable-gpu','--autoplay-policy=no-user-gesture-required','--no-first-run'] });
const page = await browser.newPage();
page.on('console', (m) => console.log('console:', m.text().slice(0, 300)));
page.on('pageerror', (e) => console.log('pageerror:', e.message.slice(0, 300)));
await page.goto('http://127.0.0.1:8799/');
await new Promise((r) => setTimeout(r, 4000));
console.log(JSON.stringify(await page.evaluate(() => window.__state), null, 2).slice(0, 1500));
await browser.close(); server.close();
