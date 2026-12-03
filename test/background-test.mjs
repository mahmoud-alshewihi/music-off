/**
 * background-test.mjs - runs the service worker against a mocked chrome API.
 *
 *   node test/background-test.mjs
 *
 * It checks the rule that matters most for the user: a tab is muted only after the engine reports
 * that it is producing sound, and any error gives the tab its audio back and turns the extension off.
 */

import assert from 'assert';

const listeners = [];
const sent = [];
const muteCalls = [];
const tabState = { 1: { muted: false } };

globalThis.chrome = {
  runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onInstalled: { addListener: () => {} },
    sendMessage: async (msg) => {
      sent.push(msg);
      if (msg.type === 'MO_ENGINE_START') return { ok: true, count: 1 };
      if (msg.type === 'MO_ENGINE_STOP_TAB') return { ok: true };
      if (msg.type === 'MO_ENGINE_STOP_ALL') return { ok: true };
      return undefined;
    },
    getURL: (p) => 'chrome-extension://test/' + p
  },
  storage: { local: { get: (keys, cb) => cb({}), set: () => {} } },
  tabs: {
    get: async (id) => ({ id, title: 'Tab ' + id, mutedInfo: { muted: tabState[id] ? tabState[id].muted : false } }),
    update: async (id, props) => {
      if (props.muted !== undefined) {
        if (!tabState[id]) tabState[id] = { muted: false };
        tabState[id].muted = props.muted;
        muteCalls.push([id, props.muted]);
      }
    },
    query: async () => [{ id: 1, url: 'https://example.com', title: 'Example' }],
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} }
  },
  offscreen: { hasDocument: async () => true, createDocument: async () => {} },
  scripting: { executeScript: async () => {} },
  commands: { onCommand: { addListener: () => {} } },
  windows: { get: () => {}, update: async () => {} },
  tabCapture: { getMediaStreamId: (opts, cb) => cb('stream-1') }
};

await import(new URL('../background.js', import.meta.url).href);

const onMessage = listeners[0];
assert.ok(onMessage, 'background registered a message listener');

function send(msg, sender = {}) {
  return new Promise((resolve) => {
    const responded = { value: false };
    const ret = onMessage(msg, sender, (value) => { responded.value = true; resolve(value); });
    if (ret !== true && !responded.value) resolve(undefined);
  });
}

const started = await send({ type: 'MO_START', tabId: 1, streamId: 'stream-1' });
assert.ok(started && started.ok, 'start failed: ' + JSON.stringify(started));
assert.strictEqual(started.state.enabled, true);
assert.strictEqual(started.state.tabs.length, 1);
assert.deepStrictEqual(muteCalls, [], 'the tab must not be muted before the engine produces sound');

await send({ type: 'MO_STATUS', state: 'active', tabId: 1 });
assert.deepStrictEqual(muteCalls, [[1, true]], 'the tab should be muted once the engine is playing');

const stateAfterActive = await send({ type: 'MO_GET_STATE' });
assert.strictEqual(stateAfterActive.enabled, true);
assert.strictEqual(stateAfterActive.tabs[0].playing, true);

await send({ type: 'MO_STATUS', state: 'error', tabId: 1, error: 'boom' });
assert.deepStrictEqual(muteCalls, [[1, true], [1, false]], 'an error must give the tab its audio back');

const stateAfterError = await send({ type: 'MO_GET_STATE' });
assert.strictEqual(stateAfterError.enabled, false, 'the extension should be off after its last tab failed');
assert.strictEqual(stateAfterError.tabs.length, 0);

// A status for a tab we are not tracking must not mute anything.
await send({ type: 'MO_STATUS', state: 'active', tabId: 99 });
assert.deepStrictEqual(muteCalls, [[1, true], [1, false]], 'an unknown tab must not be muted');

console.log('background test passed: mute only after sound, error restores audio, unknown tabs ignored');
process.exit(0);
