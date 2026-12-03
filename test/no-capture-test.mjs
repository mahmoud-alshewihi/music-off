/**
 * no-capture-test.mjs - the sharing indicator must never appear unless the user asks for the fallback.
 *
 *   node test/no-capture-test.mjs
 *
 * Chrome badges any tab the extension captures. So tabCapture may only be reachable from the explicit
 * fallback button in the popup: no automatic path, no background trigger, no content script.
 */

import fs from 'fs';
import path from 'path';
import assert from 'assert';

const root = new URL('..', import.meta.url).pathname;
const files = fs.readdirSync(root).filter((f) => /\.(js|html)$/.test(f));
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const captureUsers = files.filter((f) => /tabCapture|getMediaStreamId|getUserMedia/.test(read(f)));

assert.deepStrictEqual(
  captureUsers.sort(),
  ['offscreen.js', 'popup.js'],
  'tab capture may only be started from the popup fallback button and consumed in the offscreen engine, found: '
    + JSON.stringify(captureUsers)
);

// Only the popup may ask for a stream id, and only inside the fallback handler.
const popup = read('popup.js');
const streamIdCalls = (popup.match(/getMediaStreamId/g) || []).length;
assert.strictEqual(streamIdCalls, 1, 'the popup must ask for a stream id in exactly one place');
const fallbackBody = popup.slice(popup.indexOf('async function captureTab()'));
assert.ok(fallbackBody.indexOf('getStreamId(tabId)') > 0, 'the only stream request must be inside captureTab');
assert.ok(/fallbackBtn'\)\.addEventListener\('click', captureTab\)/.test(popup), 'captureTab must be wired to the button only');

// No automatic sender of the capture messages: the popup sends them, nothing else.
for (const f of files) {
  if (f === 'popup.js') continue;
  assert.ok(!/sendMessage\(\s*\{\s*type:\s*'MO_(START|ADD_TAB)'/.test(read(f)), f + ' must not start a capture');
}

// Start and stop of the whole extension must not capture anything: they only write the switch.
const background = read('background.js');
assert.ok(/case 'MO_START':/.test(background), 'the fallback message is still handled');
assert.ok(!/mo_enabled[\s\S]{0,200}captureTab/.test(background), 'flipping the switch must not capture a tab');

console.log('no-capture test passed: tab capture is reachable only from the fallback button');
