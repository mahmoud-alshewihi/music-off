# Music Off

A Chrome extension that takes the music out of a web video and leaves the speech. One switch, and
every page you open is cleaned automatically: no per-tab activation, no screen-sharing indicator.

## بالعربي

إضافة كروم بتشيل الموسيقى من أي فيديو وبتسيب الكلام.

- زرار واحد: شغّل. بعد كده أي فيديو في أي تاب بيتنضف لوحده، من غير ما تفتح الإضافة على كل تاب.
- مفيش علامة مشاركة على التاب: الصوت بيتاخد من الفيديو نفسه جوه الصفحة، مش من التاب.
- سلايدر للقوة، وحماية للكلام الضعيف، وواجهة عربي مع زرار EN.
- كل الحساب على جهازك، مفيش أي صوت بيتبعت لأي سيرفر.

## How it works

```
page <video> / <audio>
   -> content script takes the element's audio into an AudioContext
   -> page-bridge (AudioWorklet, 480-sample frames)
   -> page-worker (RNNoise model + chain.js)
   -> speakers
```

- `content.js` runs on every http/https page. While the extension is on it attaches the page's own
  media elements, so no tab capture is involved and Chrome shows nothing.
- `page-bridge.js` is the audio thread in the page: it cuts the stream into the model's frames and
  plays back what comes out. When the model has nothing ready it plays the page's audio untouched,
  so a failure never leaves a video silent.
- `page-worker.js` loads the model once per page and runs `chain.js` on every frame.
- `dsp.js` is the strength blend and the voice floor.
- `background.js` + `offscreen.js` are the fallback path: if a page cannot be reached from inside
  (cross-origin media without CORS, or a player that keeps its audio away from the DOM), the popup
  can capture the whole tab instead. That path shows Chrome's sharing indicator, which is why it is
  not the default.

Safety rules, because a mistake here silences the video: an element is only taken over when the
audio context is actually running; the element always keeps a path to the speakers (bypassed or
processed); media that WebAudio would silence (cross-origin without CORS) is left alone.

## Measured results

Two real recordings, 20 s each at 48 kHz: speech (LibriVox, public domain) and piano music
(Musopen, public domain). `npm test` reproduces the model numbers.

RNNoise alone, and with this extension's strength blend and voice floor at the default 90%:

| | music only | speech+music, 0 dB | +6 dB music |
| --- | --- | --- | --- |
| model alone | -14.5 dB | SI-SDR 4.6, 43/1128 frames lost | SI-SDR 2.0, 73/1128 lost |
| 90% + protect | -9.1 dB | SI-SDR 4.6, 0/1128 lost | SI-SDR -0.3, 0/1128 lost |

"Lost" counts 10 ms frames where the clean speech is audible but the output sits more than 15 dB
below it, so the word is effectively gone.

RNNoise is a speech enhancer, not a music separator: it removes music because it treats everything
that is not speech as noise. That is why it is small and fast, and also why music is still audible
under a busy mix. A stronger model is the next change; DeepFilterNet 3 (Apache-2.0) measured on the
same material at its default settings gives -44.8 dB on music alone and SI-SDR 14.7 / 10.6 / 6.1 at
-6 / 0 / +6 dB, which is the target, but its realtime pipeline has to be ported to run in the
browser before it can ship.

## Model and licences

- [RNNoise](https://github.com/xiph/rnnoise) by Xiph.Org, Jean-Marc Valin and contributors:
  BSD-3-Clause. The WebAssembly build in `vendor/rnnoise.js` is
  [@shiguredo/rnnoise-wasm](https://github.com/shiguredo/rnnoise-wasm) 2025.1.5, Apache-2.0.
  Full texts in `NOTICE` and `vendor/LICENSE-rnnoise-wasm.txt`.
- Everything else in this repository is original code, MIT licensed. See `LICENSE`.

## Privacy

No server, no network requests. The model ships inside the package and runs in a worker on your
machine. Audio never leaves the browser.

## Limits

- Chrome and Chromium-based browsers, version 116 or newer.
- Media that the page serves cross-origin without CORS cannot be routed through WebAudio (the
  browser silences it), so those pages are skipped; use the tab-capture fallback there.
- Pages that already route their own media through WebAudio cannot be re-routed by an extension.
  The element is left untouched.
- DRM-protected playback cannot be processed.
- If a page never gets a click or key press, Chrome keeps its audio context suspended. The extension
  retries on every play event and gesture, so a page that is already playing sound starts as soon as
  the browser allows audio. The popup shows the live state (media found / attached, context state,
  frames processed) so it is never a guess.

## Why another extension removes the music completely

A tab-capture extension that does remove music on short videos (NoMusic, ISC-licensed) does not use a
better model than the one here. It runs FastEnhancer (MIT, `aask1357/fastenhancer`) and then RNNoise,
and the stage that actually makes the music disappear is a **speech gate** on top of RNNoise's own
speech probability: frames the model calls "no speech" are faded to silence instead of being turned
down. Measured here on speech with music over it:

| configuration | music alone | voice kept (SI-SDR) | music left under speech at +6 dB |
|---|---|---|---|
| one model pass, no gate (the build before this) | -10.4 dB | 12.7 dB | -2.4 dB |
| one pass + speech gate | **-25.5 dB** | 11.1 dB | **-4.4 dB** |
| two passes + gate | -26.8 dB | 7.0 dB | -0.8 dB |

The gate is worth about 15 dB of extra music removal and costs almost nothing in voice quality; a
second model pass costs a lot of voice quality for almost no extra music removal, so it is not used.
`node test/gate-bench.mjs` reproduces the table.

FastEnhancer was measured too (48 kHz, 512-sample hop, ONNX): -16.9 dB on music alone, 8.9% of one
core at single-thread speed in native onnxruntime. It is not shipped: the gate reaches a better
result with the model already here, and adding it would add ~6 MB of runtime plus model per tab. Its
licence (MIT, Copyright (c) 2025 AHN Sung Hwan) allows shipping it later with attribution if wanted.

## What the model costs

Measured on this machine, one thread, 20 seconds of audio through the shipped chain
(`node test/measure-cpu.mjs`):

| | processor time | RTF | share of one core | memory |
|---|---|---|---|---|
| RNNoise (shipped) | 179 ms | 0.009 | 0.9% | ~90 MB process, ~0.5 MB model |
| DeepFilterNet 3 (native reference) | 1.24 s | 0.062 | 6.2% | 56 MB peak, 8 MB model |

DeepFilterNet 3 removes far more music (-44.8 dB on music alone against -14.5 dB here) and costs
about seven times the processor time in its own native build. Running it in a browser through ONNX
Runtime Web would add interpreter overhead on top of that; the honest estimate is 20-30% of one core
per tab rather than 1%. No openly licensed model lighter than DeepFilterNet 3 does real music
separation: the light end of the range is RNNoise, which is what ships.

## Version history

The manifest version stays at **1.0.0** - that is the number chrome://extensions shows, and it is
deliberately not bumped from build to build. (A Web Store upload would need a higher number each
time; loaded unpacked, the number is cosmetic.)

**Current build - the in-page route.** Every page processes its own video audio, so the extension
works on every tab automatically and Chrome shows no sharing indicator. Turning it on also injects
into tabs that were already open. The audio context is created on the first media play or page
gesture and keeps retrying until the browser allows sound. Tab capture is kept as an explicit
fallback, and the popup only offers it when the in-page route is not processing.

**Earlier build - tab capture only.** One tab at a time, then several through a shared ring buffer,
with a sharing indicator Chrome forces on every captured tab.

**First build.** Fixed total silence: the worker waited with `Atomics.waitAsync` on a `Uint32Array`,
which throws, so the worker died while the tab was already muted.

## Development

```
npm test            # benchmark the model chain over the two test recordings
npm run test:ring   # worker through shared-memory rings (tab-capture path)
npm run test:bridge # audio worklet: frame assembly and dropped lead-in
npm run test:page   # in-page worklet + worker, including the pass-through fallback
npm run test:bg     # service worker against a mocked chrome API
npm run test:all    # all of the above
```

These run the real files, not copies.
