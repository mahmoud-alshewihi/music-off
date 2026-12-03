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
- If a page never gets a click or key press, Chrome may keep its audio context suspended; the popup
  says so, and the first click on the page fixes it.

## Version history

**2.0.0** - the in-page route. Every page processes its own video audio, so the extension works on
every tab automatically and Chrome shows no sharing indicator. Tab capture is kept as an explicit
fallback for pages the in-page route cannot reach.

**1.1.0** - more than one tab at a time through tab capture.

**1.0.1** - fixed total silence: the worker waited with `Atomics.waitAsync` on a `Uint32Array`, which
throws, so the worker died while the tab was already muted.

**1.0.0** - first release.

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
