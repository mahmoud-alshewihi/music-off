import puppeteer from 'puppeteer-core';
const EXT = '/tmp/build/music-off';
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: false,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--no-sandbox','--disable-setuid-sandbox',`--disable-extensions-except=${EXT}`,`--load-extension=${EXT}`,
         '--no-first-run','--no-default-browser-check','--window-size=1280,900','--enable-logging=stderr','--v=1'],
  defaultViewport: null,
  dumpio: false
});
const page = await browser.newPage();
await page.goto('chrome://extensions', { waitUntil: 'domcontentloaded' }).catch((e)=>console.log('goto err', e.message));
await new Promise(r=>setTimeout(r,2000));
const info = await page.evaluate(() => {
  const mgr = document.querySelector('extensions-manager');
  const out = { mgr: !!mgr, items: [], toolbar: null };
  const list = mgr && mgr.shadowRoot && mgr.shadowRoot.querySelector('extensions-item-list');
  const items = list && list.shadowRoot ? [...list.shadowRoot.querySelectorAll('extensions-item')] : [];
  out.items = items.map((it) => {
    const sr = it.shadowRoot;
    const name = sr && sr.querySelector('#name');
    const errBtn = sr && sr.querySelector('#errors-button');
    const enableToggle = sr && sr.querySelector('#enableToggle');
    return { id: it.id, name: name && name.textContent.trim(), errors: errBtn && errBtn.textContent.trim(), enabled: enableToggle && enableToggle.checked };
  });
  return out;
});
console.log(JSON.stringify(info, null, 2));
const version = await browser.version();
console.log('browser', version);
console.log('targets', browser.targets().map(t=>t.type()+' '+t.url().slice(0,80)));
await browser.close();
