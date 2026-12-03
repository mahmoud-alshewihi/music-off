# Music Off

A Chrome extension that takes the music out of a web video and leaves the speech, on every tab you
include, and keeps playing when you switch tabs.

## بالعربي

إضافة كروم بتشيل الموسيقى من أي فيديو على أي موقع، وبتسيب الكلام. الفيديو بيفضل زي ما هو، الصوت بس
اللي بيتنضف. الصوت بيتشغّل من الإضافة نفسها، فلو غيّرت التاب أو صغّرت النافذة الصوت بيكمل عادي.

- بيشتغل على أكتر من تاب في نفس الوقت: كل تاب تفتح النافذة منها وهو شغال بيدخل معاه.
- سلايدر للقوة: 100% = الموديل لوحده، وأقل = بيرجّع جزء من الصوت الأصلي.
- حماية الصوت الضعيف: بيمنع إن الكلام يختفي لما الموديل يغلط ويعتبره ضوضاء.
- واجهة عربية (وفي زرار EN).
- كل الحساب على جهازك. مفيش أي صوت بيتبعت لأي سيرفر.

## What it does

- Works on any `http` / `https` page that plays audio, not a list of supported sites.
- More than one tab at a time. Turn it on once, then every tab you open the popup from joins while
  it stays on. Chrome only lets an extension capture a tab it has been invoked on, so a tab you
  never open the popup on keeps its own audio - there is no way around that from an extension.
- Each included tab's audio is processed and played back by the extension itself, so the sound
  survives tab switches, window minimising and full-screen.
- Two controls that the model alone does not give you:
  - **Strength** - how much of the model to keep, from 0% (untouched original) to 100% (model only).
  - **Protect quiet speech** - a floor on the output level, so a word the model mistook for noise
    cannot disappear.

## Install

1. Download or clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode**.
3. **Load unpacked** and pick this folder.
4. Open a video, click the icon, press **Start on this tab**. `Alt+M` toggles it too.

Chrome 116 or newer.

## How it works

```
tab audio  ->  audio-bridge (AudioWorklet, 480-sample frames)
           ->  shared ring buffer
           ->  rnnoise-worker (RNNoise, 48 kHz, two channels)
           ->  chain.js (blend + voice floor)
           ->  shared ring buffer
           ->  audio-bridge  ->  gain  ->  speakers
```

- `background.js` keeps the list of included tabs, opens the offscreen document, and mutes a tab
  once its model is producing sound so the original does not play on top of the cleaned audio.
- `offscreen.js` owns one shared AudioContext and one graph per tab: stream, worklet, worker,
  analyser and output gain.
- `audio-bridge.js` is the audio thread. It cuts the stream into the model's 480-sample frames and
  plays back whatever comes out. It also drops the first two output frames, because the model
  answers two frames late; that keeps the audio in sync with the picture.
- `rnnoise-worker.js` loads the model once and runs the ring loop. `chain.js` is the per-frame path:
  model, then blend, then the floor. It is separate from the worker so the same code can be
  benchmarked headless.
- `dsp.js` is the blend and the floor: mix the model output with the untouched original by the
  strength setting, then lift the frame back up to at least 22% of the original level whenever the
  model has pushed it lower, then a soft limiter.

## Measured results

Two real recordings, 20 s each at 48 kHz: speech (LibriVox, public domain) and piano music
(Musopen, public domain). `npm test` reproduces the table.

Music-only attenuation, higher is better:

| setting | music only |
| --- | --- |
| model alone | -14.5 dB |
| 100% + protect | -10.6 dB |
| 90% + protect (default) | -9.1 dB |

Speech with music mixed in. "Lost" counts 10 ms frames where the clean speech is audible but the
output sits more than 15 dB below it, so the word is effectively gone:

| music level | model alone | 90% + protect |
| --- | --- | --- |
| -6 dB | SI-SDR 7.5 dB, 29/1128 lost | SI-SDR 8.2 dB, 0/1128 lost |
| 0 dB | SI-SDR 4.6 dB, 43/1128 lost | SI-SDR 4.6 dB, 0/1128 lost |
| +6 dB | SI-SDR 2.0 dB, 73/1128 lost | SI-SDR -0.3 dB, 0/1128 lost |

Read that honestly: the protection trades music suppression for speech. Where the music is louder
than the speech (+6 dB), mixing the original back in costs SI-SDR and leaves more music audible,
because the floor cannot tell a dropped word from a quiet music passage. It never dropped a speech
frame in any of these runs, which is the failure that matters most when you are watching something
to understand it.

RNNoise is a speech enhancer, not a music separator. It removes music because it classifies
everything that is not speech as noise. That is why it is small and fast, and also why it will
sometimes take a breath, a laugh or a quiet word with it; that is what the two controls are for.

## Model and licences

- [RNNoise](https://github.com/xiph/rnnoise) by Xiph.Org, Jean-Marc Valin and contributors:
  BSD-3-Clause. The WebAssembly build in `vendor/rnnoise.js` is
  [@shiguredo/rnnoise-wasm](https://github.com/shiguredo/rnnoise-wasm) 2025.1.5, Apache-2.0.
  Full texts in `NOTICE` and `vendor/LICENSE-rnnoise-wasm.txt`.
- Everything else in this repository is original code, MIT licensed. See `LICENSE`.

## Privacy

The extension has no server and makes no network requests. The model ships inside the package and
runs in a worker on your machine. Audio never leaves the browser.

## Limits

- Chrome and Chromium-based browsers, version 116 or newer. Firefox does not have `tabCapture` or
  offscreen documents.
- Chrome only allows capturing a tab the extension has been invoked on (the icon click or the
  shortcut grants that one tab, until it navigates). So "every tab with audio" is not something an
  extension can do by itself: while it is on, each tab you open the popup on joins automatically,
  and tabs you never touch keep their music. The popup shows how many tabs are included.
- Capture can fail on DRM-protected playback; those pages cannot be captured.
- The signal path is tested headless. The capture and playback path needs a real browser, so please
  open an issue with the page and what you heard if something is off.
- If the worker falls behind by more than the 240 ms ring buffer, audio pauses for a moment instead
  of crackling.

## Troubleshooting

**No sound at all.** Press **Stop**. That restores the tab's own audio immediately; the extension
never keeps a tab muted on its own. Then send the error text the popup shows. Version 1.0.1 fixed
exactly this: the worker's wait call used the wrong typed array, the worker died the moment it
started, and because the tab had already been muted the result was silence with no error. Now the
tab is only muted after the model has actually produced sound, a dead worker reports itself, and a
12 second watchdog turns a stuck start into a visible error instead of silence.

**Sound stutters or drops out.** The ring between the audio thread and the model holds 240 ms. A
machine busy enough to miss that will pause rather than crackle.

## Version history

**1.1.0** - more than one tab at a time. One shared AudioContext, one graph per included tab, and
the popup adds whatever tab it is opened from while the extension is on.

**1.0.1** - fixed total silence. The worker waited with `Atomics.waitAsync` on a `Uint32Array`,
which throws, so the worker died right after startup while the tab was already muted. The tab is now
muted only after the model produces sound, worker errors stop the session, and a 12 second watchdog
turns a stuck start into a visible error.

**1.0.0** - first release.

## Development

```
npm test           # benchmark the real chain over the two test recordings
npm run test:ring  # drive the real worker through shared-memory rings
npm run test:bridge # run the audio worklet: frame assembly and the dropped lead-in
npm run test:bg     # run the service worker against a mocked chrome API
npm run test:all    # all of the above
```

These run the real files, not copies: `test:ring` loads `rnnoise-worker.js` with a small `self` shim
and pushes frames through the same ring the worklet writes; `test:bridge` loads `audio-bridge.js`
and checks that input quanta become whole model frames and that the two lead-in frames are dropped
without adding latency; `test:bg` checks the rule that a tab is muted only after the engine reports
sound, and that an error gives the tab its audio back.

The benchmark needs two mono 48 kHz float32 files; pass their paths as arguments if they are not in
the default location.
