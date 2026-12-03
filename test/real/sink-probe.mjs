import puppeteer from 'puppeteer-core';
import { execSync, spawn } from 'node:child_process';
const URL_ = process.env.URL;
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: false, enableExtensions: ['/tmp/build/music-off'], args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--window-size=1200,900'], defaultViewport: null });
const page = await browser.newPage();
await page.bringToFront();
await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 3500));
await page.evaluate(() => { for (const el of document.querySelectorAll('video,audio')) { el.muted = false; el.volume = 1; el.play && el.play().catch(()=>{}); } }).catch(() => {});
await new Promise((r) => setTimeout(r, 2000));
let inputs = '';
try { inputs = execSync('pactl list short sink-inputs').toString(); } catch (e) { inputs = 'err ' + e.message; }
const rec = spawn('parecord', ['--device=auto_null.monitor', '--format=s16le', '--rate=48000', '--channels=2', '--file-format=wav', '/tmp/build/rec-sink.wav'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 6000));
rec.kill('SIGINT');
await new Promise((r) => setTimeout(r, 500));
let inputs2 = '';
try { inputs2 = execSync('pactl list short sink-inputs').toString(); } catch (e) { inputs2 = 'err'; }
const state = await page.evaluate(() => Array.from(document.querySelectorAll('video,audio')).map((el) => ({ muted: el.muted, vol: el.volume, paused: el.paused, t: el.currentTime })));
console.log(JSON.stringify({ url: URL_, sinkInputsDuring: inputs.trim(), sinkInputsAfter: inputs2.trim(), state }, null, 1));
await browser.close();
