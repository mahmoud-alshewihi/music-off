import puppeteer from 'puppeteer-core';
const URL_ = process.env.URL;
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: ['/tmp/build/music-off'], args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--no-first-run'], defaultViewport: null });
const page = await browser.newPage();
await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 4000));
const frames = page.frames().map((f) => ({ url: f.url().slice(0, 90) }));
const perFrame = [];
for (const f of page.frames()) {
  try {
    const info = await f.evaluate(() => ({
      videos: Array.from(document.querySelectorAll('video,audio')).map((el) => ({ src: String(el.currentSrc || el.src || '').slice(0, 50), stream: !!el.srcObject, paused: el.paused, ready: el.readyState }))
    }));
    perFrame.push({ url: f.url().slice(0, 80), ...info });
  } catch (err) { perFrame.push({ url: f.url().slice(0, 80), err: String(err && err.message).slice(0, 60) }); }
}
console.log(JSON.stringify({ frames, perFrame }, null, 1));
await browser.close();
