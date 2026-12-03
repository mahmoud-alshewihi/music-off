import puppeteer from 'puppeteer-core';
const URL_ = process.env.URL || 'https://www.youtube.com/watch?v=iWN-kW-qpfc';
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome', headless: false,
  userDataDir: '/tmp/build/chrome-profile',
  enableExtensions: ['/tmp/build/music-off'],
  ignoreDefaultArgs: ['--enable-automation'],
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--disable-blink-features=AutomationControlled', '--window-size=1200,900'],
  defaultViewport: null
});
const page = await browser.newPage();
await page.bringToFront();
await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => console.log('goto', String(e).slice(0, 80)));
await new Promise((r) => setTimeout(r, 6000));
const before = await page.evaluate(() => ({ title: document.title, body: document.body.innerText.slice(0, 160), videos: Array.from(document.querySelectorAll('video')).map((v) => ({ paused: v.paused, ready: v.readyState, t: v.currentTime, src: String(v.currentSrc).slice(0, 40) })) }));
// Press play through the player's own button, then the keyboard.
try { await page.click('.ytp-play-button', { delay: 50 }); } catch (_) {}
await new Promise((r) => setTimeout(r, 3000));
try { await page.keyboard.press('k'); } catch (_) {}
await new Promise((r) => setTimeout(r, 4000));
const after = await page.evaluate(() => Array.from(document.querySelectorAll('video')).map((v) => ({ paused: v.paused, ready: v.readyState, t: v.currentTime, src: String(v.currentSrc).slice(0, 40) })));
console.log(JSON.stringify({ before, after }, null, 1));
await browser.close();
