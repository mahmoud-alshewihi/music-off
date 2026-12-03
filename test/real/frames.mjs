import puppeteer from 'puppeteer-core';
const urls = process.argv.slice(2);
const b = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: false, args: ['--no-sandbox','--disable-setuid-sandbox','--no-first-run','--window-size=1280,900'], defaultViewport: null });
for (const u of urls) {
  const p = await b.newPage();
  try {
    await p.goto(u, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await new Promise((r) => setTimeout(r, 3000));
    const info = await p.evaluate(() => ({
      title: document.title.slice(0, 50),
      videos: document.querySelectorAll('video').length,
      iframes: Array.from(document.querySelectorAll('iframe')).map((f) => String(f.src).slice(0, 60)).slice(0, 4),
      body: document.body.innerText.replace(/\s+/g, ' ').slice(0, 100)
    }));
    console.log(JSON.stringify({ u, ...info }));
  } catch (e) { console.log(JSON.stringify({ u, err: String(e).slice(0, 60) })); }
  await p.close().catch(() => {});
}
await b.close();
