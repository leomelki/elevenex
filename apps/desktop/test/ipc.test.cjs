const { createRequire } = require('node:module');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const vm = require('node:vm');

test('observes the Windows caption press without handling other native controls', async () => {
  const source = await readFile(require.resolve('../dist/title-bar-press'), 'utf8');
  const hooks = new Map();
  const window = { hookWindowMessage: (message, callback) => hooks.set(message, callback) };
  let presses = 0;
  for (const platform of ['darwin', 'linux', 'win32']) {
    const exports = {};
    vm.runInNewContext(source, { exports, process: { platform } });
    exports.observeTitleBarPress(window, () => { presses++; });
    assert.equal(hooks.size, platform === 'win32' ? 1 : 0);
  }
  const leftPress = hooks.get(0x00a1);
  const hitTest = Buffer.alloc(8);
  for (const control of [1, 9, 12, 20]) { // client, maximize, resize, close
    hitTest.writeUInt32LE(control);
    leftPress(hitTest);
  }
  assert.equal(presses, 0);
  hitTest.writeUInt32LE(2);
  assert.equal(leftPress(hitTest), undefined);
  assert.equal(presses, 1);
});

test('clipboard IPC validates trust, arity and UTF-8 bounds, awaits native writes and unregisters', async () => {
  const handlers = new Map(), writes = [];
  const ipc = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/ipc'), 'utf8'), {
    exports: ipc, require: () => ({ ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler),
      removeHandler: channel => handlers.delete(channel),
    } }),
  });
  let complete;
  const nativeWrite = new Promise(resolve => { complete = resolve; });
  let failure;
  const module = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/clipboard'), 'utf8'), {
    exports: module, Buffer, require: name => name === './ipc' ? ipc : { clipboard: {
      writeText: text => { writes.push(text); return failure ? Promise.reject(failure) : nativeWrite; },
    } },
  });
  const frame = {}, sender = { id: 42 }, event = { senderFrame: frame, sender };
  const stop = module.registerClipboardIpc((candidate, contents) => candidate === frame && contents === sender);
  const write = handlers.get('clipboard:write-text');
  for (const badEvent of [{ senderFrame: {}, sender }, { senderFrame: null, sender }, { senderFrame: frame, sender: { id: 43 } }]) {
    assert.throws(() => write(badEvent, 'copy'), /Untrusted/);
  }
  const maxBytes = 16 * 1024 * 1024;
  for (const args of [[], [null], [42], [{}], ['copy', 'selection'], ['x'.repeat(maxBytes + 1)], ['é'.repeat(maxBytes / 2 + 1)]]) {
    assert.throws(() => write(event, ...args), /Clipboard requires/);
  }
  assert.equal(writes.length, 0);
  let settled = false;
  const text = '  café 👩🏽‍💻\n\t代码\r\n';
  const pending = write(event, text).then(() => { settled = true; });
  await Promise.resolve(); assert.equal(settled, false);
  complete(); await pending; assert.equal(settled, true);
  await write(event, ''); // Empty text deliberately clears the text clipboard.
  const boundary = 'é'.repeat(maxBytes / 2);
  await write(event, boundary);
  assert.deepEqual(writes, [text, '', boundary]);
  failure = new Error('Native clipboard unavailable');
  await assert.rejects(write(event, 'retry'), /Native clipboard unavailable/);
  stop(); assert.equal(handlers.size, 0);
});

test('backend IPC validates the sender and all zero-argument operations, and cleans up events', async () => {
  const handlers = new Map();
  const events = [];
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (...args) => events.push(args) } };
  const ipcExports = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/ipc'), 'utf8'), {
    exports: ipcExports,
    require: name => {
      assert.equal(name, 'electron');
      return { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, BrowserWindow: { getAllWindows: () => [window] } };
    },
  });
  const backendExports = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/backend/ipc'), 'utf8'), {
    exports: backendExports, require: () => ipcExports,
  });
  const status = { phase: 'checking', version: null };
  let listener;
  let cleaned = false;
  const manager = {
    snapshot: () => status, start: async () => status, restart: async () => status,
    subscribe: fn => { listener = fn; return () => { cleaned = true; }; },
  };
  const frame = {};
  const sender = {};
  const stop = backendExports.registerBackendIpc(manager, (candidate, contents) => candidate === frame && contents === sender);
  for (const handler of handlers.values()) {
    assert.throws(() => handler({ senderFrame: {}, sender }), /Untrusted/);
    assert.throws(() => handler({ senderFrame: frame, sender }, 'unexpected'), /no arguments/);
    assert.deepEqual(await handler({ senderFrame: frame, sender }), status);
  }
  listener(status);
  assert.deepEqual(events, [['backend:changed', status]]);
  stop();
  assert.equal(cleaned, true);
});

test('remote IPC derives window ownership from the trusted sender, validates arity and removes handlers', async () => {
  const handlers = new Map(); const removed = []; const calls = [];
  const ipcExports = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/ipc'), 'utf8'), {
    exports: ipcExports, require: () => ({ ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler), removeHandler: channel => removed.push(channel),
    } }),
  });
  const remoteExports = {}; const opened = [];
  vm.runInNewContext(await readFile(require.resolve('../dist/remote/ipc'), 'utf8'), {
    exports: remoteExports, process: { platform: 'darwin' }, require: name => {
      if (name === '../ipc') return ipcExports;
      if (name === './validation') return require('../dist/remote/validation');
      if (name === 'electron') return {
        BrowserWindow: { getAllWindows: () => [{ webContents: { id: 42 }, isDestroyed: () => false }] },
        dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ['/chosen/identity'] }) },
        shell: { openExternal: async url => { opened.push(url); } },
      };
      return require(name);
    },
  });
  const manager = new Proxy({}, { get: (_target, method) => (...args) => { calls.push([method, ...args]); return 'snapshot'; } });
  const frame = {}; const sender = { id: 42 };
  const stop = remoteExports.registerRemoteIpc(manager, { snapshot: () => ({ phase: 'idle', version: null }) }, (candidate, contents) => candidate === frame && contents === sender);
  for (const [, channel, args] of require('./remote-contract.cjs').calls) {
    const handler = handlers.get(channel); assert.ok(handler, channel);
    assert.throws(() => handler({ senderFrame: {}, sender }, ...args), /Untrusted/);
    assert.throws(() => handler({ senderFrame: frame, sender }, ...args, 'extra'), /Unexpected/);
    await handler({ senderFrame: frame, sender }, ...args);
  }
  assert.ok(calls.some(call => call[0] === 'disconnect' && call[1] === 42));
  assert.ok(calls.some(call => call[0] === 'answer' && call[1] === 42));
  assert.ok(calls.some(call => call[0] === 'grantFile' && call[1] === 'identity' && call[2] === '/chosen/identity'));
  assert.deepEqual(opened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'], 'only the fixed privacy pane opens');
  stop(); assert.deepEqual(removed.sort(), [...handlers.keys()].sort());
});

test('backend lifecycle IPC validates arity, isolates window ownership and unregisters handlers', async () => {
  const handlers = new Map(); const calls = [];
  const ipcExports = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/ipc'), 'utf8'), {
    exports: ipcExports, require: () => ({ ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler), removeHandler: channel => handlers.delete(channel),
    } }),
  });
  const clientExports = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/backend-client/ipc'), 'utf8'), {
    exports: clientExports, require: name => name === '../ipc' ? ipcExports : {
      registerTaskTerminalIpc: () => () => {},
      registerSessionChatStreamIpc: () => () => {},
      registerTerminalStreamIpc: () => () => {}, registerTerminalPreferencesIpc: () => () => {}, TerminalPreferences: class {},
    },
  });
  const frame = {}; const sender = { id: 42 };
  const client = { state: id => calls.push(['state', id]) };
  const stop = clientExports.registerBackendClientIpc(client, (candidate, contents) => candidate === frame && contents === sender);
  const event = { senderFrame: frame, sender };
  const state = handlers.get('backend-client:state'); assert.equal(handlers.has('backend-client:info'), false);
  assert.throws(() => state({ senderFrame: {}, sender }), /Untrusted/);
  assert.throws(() => state(event, 'extra'), /no arguments/);
  state(event);
  assert.deepEqual(calls, [['state', 42]]);
  stop(); assert.equal(handlers.size, 0);
});

test('machine IPC verifies main-frame ownership, bounds suggestions and validates new-window selection', async () => {
  const handlers = new Map(); const calls = [];
  const ipcExports = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/ipc'), 'utf8'), {
    exports: ipcExports, require: () => ({ ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler), removeHandler: channel => handlers.delete(channel),
    } }),
  });
  const machineExports = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/machines/ipc'), 'utf8'), {
    exports: machineExports, require: name => {
      if (name === '../ipc') return ipcExports;
      if (name === '../remote/validation') return require('../dist/remote/validation');
      if (name === './ssh-hosts') return { sshHostSuggestions: (_path, query) => { calls.push(['suggestions', query]); return []; } };
      return require(name);
    },
  });
  const frame = {}, sender = { id: 42 }, event = { senderFrame: frame, sender };
  const machines = {
    connectAction: (...args) => calls.push(['account', ...args]),
    edit: (...args) => calls.push(['edit', ...args]), disconnect: (...args) => calls.push(['disconnect', ...args]),
    remove: (...args) => calls.push(['remove', ...args]), undoRemove: (...args) => calls.push(['undo', ...args]), dismissRemoval: (...args) => calls.push(['dismiss', ...args]),
    snapshot: id => calls.push(['state', id]), opened: (id, selection) => calls.push(['opened', id, selection]),
    validateSelection: value => value === null ? null : require('../dist/remote/validation').selection(value),
  };
  const stop = machineExports.registerMachineIpc(machines, (candidate, contents) => candidate === frame && contents === sender, selection => calls.push(['window', selection]));
  for (const [, channel, args] of require('./machine-contract.cjs').calls) {
    const handler = handlers.get(channel); assert.ok(handler);
    assert.throws(() => handler({ senderFrame: {}, sender }, ...args), /Untrusted/);
    assert.throws(() => handler(event, ...args, 'extra'), /Unexpected/);
    await handler(event, ...args);
  }
  assert.ok(calls.some(call => call[0] === 'opened' && call[1] === 42));
  assert.throws(() => handlers.get('machines:new-window')(event, { kind: 'local', command: 'evil' }), /Invalid/);
  for (const query of ['x'.repeat(254), '\0', 42]) assert.throws(() => handlers.get('machines:ssh-hosts')(event, query), /Invalid/);
  stop(); assert.equal(handlers.size, 0);
});

test('artefact IPC rejects untrusted arguments and revokes only the matching lease', async () => {
  const handlers = new Map();
  const ipc = {}, artefacts = {};
  vm.runInNewContext(await readFile(require.resolve('../dist/ipc'), 'utf8'), { exports: ipc,
    require: () => ({ ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler: name => handlers.delete(name) } }) });
  const requireArtefacts = createRequire(require.resolve('../dist/artefacts/ipc'));
  const requests = [];
  const body = '<h1>Report</h1>';
  const metadata = { taskId: 2, id: 'report', revision: 4, title: 'Report', folder: [], entry: true, format: 'html',
    bytes: Buffer.byteLength(body), publishedAt: '2026-11-29T12:00:00.000Z', parts: [], sessionId: null };
  vm.runInNewContext(await readFile(require.resolve('../dist/artefacts/ipc'), 'utf8'), { exports: artefacts, AbortController,
    require: name => {
      if (name === '../ipc') return ipc;
      if (name === '../backend-client/transport') return { requestBackendJson: async (_endpoint, request) => {
        requests.push(request.path);
        return { artefact: metadata, content: body };
      } };
      return requireArtefacts(name);
    },
  });
  const frames = new (require('../dist/artefacts/frames').ArtefactFrames)();
  const scope = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const client = {
    state: () => ({ scope: { id: scope } }),
    execute: async (_window, _scope, _key, _mutates, work) => ({ ok: true, value: await work({}, new AbortController().signal) }),
  };
  const senderFrame = {}, sender = { id: 42 }, event = { sender, senderFrame };
  const registration = artefacts.registerTaskArtefacts(client, frames, frame => frame === senderFrame, 'app://elevenex');
  const open = handlers.get('task-artefact:open'), release = handlers.get('task-artefact:release');
  const address = { taskId: 2, id: 'report', revision: 4 };
  try {
    assert.throws(() => open({ sender, senderFrame: {} }, scope, address, id), /Untrusted/);
    await assert.rejects(open(event, scope, { ...address, id: '../report' }, id), /Invalid/);
    await assert.rejects(open(event, scope, address, id, 'extra'), /Invalid/);
    assert.equal((await open(event, id, address, id)).ok, false);
    assert.deepEqual(requests, []);
    const view = await open(event, scope, address, id);
    assert.equal(view.value.payload.kind, 'html');
    assert.deepEqual(requests, ['/api/desktop-workspace/tasks/2/artefacts/report?revision=4']);
    const url = new URL(view.value.payload.url);
    const status = () => frames.handle(new globalThis.Request(url), url).status;
    release(event, scope, scope);
    assert.equal(status(), 200);
    release(event, scope, id);
    assert.equal(status(), 403);
  } finally {
    registration.dispose();
  }
  assert.equal(handlers.size, 0);
});
