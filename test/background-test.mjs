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

const storageListeners = [];
const connectListeners = [];
const injected = [];

globalThis.chrome = {
  runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    onConnect: { addListener: (fn) => connectListeners.push(fn) },
    sendMessage: async (msg) => {
      sent.push(msg);
      if (msg.type === 'MO_ENGINE_PAGE_FRAME') return { ok: true, frame: new Float32Array(msg.frame.length).fill(0.5) };
      if (msg.type === 'MO_ENGINE_START') return { ok: true, count: 1 };
      if (msg.type === 'MO_ENGINE_STOP_TAB') return { ok: true };
      if (msg.type === 'MO_ENGINE_STOP_ALL') return { ok: true };
      return undefined;
    },
    getURL: (p) => 'chrome-extension://test/' + p
  },
  storage: {
    local: { get: (keys, cb) => cb({}), set: () => {} },
    onChanged: { addListener: (fn) => storageListeners.push(fn) }
  },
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
  scripting: { executeScript: async (opts) => { injected.push(opts.target.tabId); } },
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

// Turning the extension on must reach tabs that were already open, not only new page loads.
assert.ok(storageListeners.length > 0, 'background listens for the on/off switch');
injected.length = 0;   // the capture path above already injected its own helper
storageListeners.forEach((fn) => fn({ mo_enabled: { newValue: true } }, 'local'));
await new Promise((r) => setTimeout(r, 20));
assert.deepStrictEqual(injected, [1], 'enabling must inject into tabs that are already open: ' + JSON.stringify(injected));

// The in-page route: a page port carries frames to the offscreen engine and gets them back processed.
assert.ok(connectListeners.length > 0, 'background listens for the page port');
const pageFrames = [];
const fakePort = {
  name: 'mo-page',
  sender: { tab: { id: 7 } },
  onMessage: { addListener: (fn) => { fakePort._onMessage = fn; } },
  onDisconnect: { addListener: () => {} },
  postMessage: (msg) => pageFrames.push(msg)
};
connectListeners.forEach((fn) => fn(fakePort));
fakePort._onMessage({ type: 'init', settings: { strength: 100, protect: false, gate: true } });
fakePort._onMessage({ type: 'frame', frame: new Float32Array(480 * 2).fill(0.1) });
await new Promise((r) => setTimeout(r, 40));
assert.ok(sent.some((m) => m.type === 'MO_ENGINE_PAGE_FRAME' && m.tabId === 7), 'the frame must reach the engine');
assert.ok(pageFrames.some((m) => m.type === 'frame' && m.frame.length === 960), 'the processed frame must come back to the page');

console.log('background test passed: mute only after sound, error restores audio, unknown tabs ignored, '
  + 'every open tab reached on enable');
process.exit(0);
