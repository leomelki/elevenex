const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const vm = require('node:vm');
const { MessageChannel } = require('node:worker_threads');
const { setImmediate } = require('node:timers/promises');
const remote = require('./remote-contract.cjs');
const machines = require('./machine-contract.cjs');
const artefacts = require('./artefact-contract.cjs');

test('preload exposes only the typed bridge and strips event objects', async () => {
  let bridge;
  const calls = [];
  const listeners = new Map();
  const code = await readFile(require.resolve('../dist/preload.js'), 'utf8');
  vm.runInNewContext(code, {
    exports: {}, process: { platform: 'darwin', isMainFrame: true },
    require: (name) => {
      assert.equal(name, 'electron', 'sandbox preload must not import other modules');
      return {
        contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'elevenex'); bridge = value; } },
        ipcRenderer: {
          invoke: async (...args) => { calls.push(args); return 'mock'; },
          on: (channel, fn) => listeners.set(channel, fn),
          removeListener: (channel, fn) => {
            assert.equal(listeners.get(channel), fn); listeners.delete(channel);
            return { privateElectronEmitter: true };
          },
        },
      };
    },
  });
  assert.deepEqual(Object.keys(bridge).sort(), require('./preload-contract.cjs'));
  assert.equal(Object.isFrozen(bridge), true);
  await bridge.taskBrowserPreview('scope', 7);
  assert.deepEqual(calls.splice(0), [['task-browser:preview', 'scope', 7]]);
  await bridge.desktopUpdate();
  await bridge.desktopUpdateAction('check');
  await bridge.setAutomaticUpdateChecks(false);
  assert.deepEqual(calls.splice(0), [['update:state'], ['update:action', 'check'], ['update:automatic', false]]);
  const changes = [];
  const stopUpdates = bridge.onDesktopUpdate((...args) => changes.push(args));
  listeners.get('update:changed')({ private: true }, { phase: 'available' });
  assert.deepEqual(changes, [[{ phase: 'available' }]]);
  assert.equal(stopUpdates(), undefined);
  assert.equal(listeners.has('update:changed'), false);
  await bridge.appVersion();
  await bridge.gitStatus('/workspace');
  await bridge.backendStatus();
  await bridge.retryBackend();
  await bridge.restartBackend();
  assert.deepEqual(calls, [['app:version'], ['git:status', '/workspace'], ['backend:status'], ['backend:retry'], ['backend:restart']]);
  calls.length = 0;
  await bridge.writeClipboardText('  café 👩🏽‍💻\n\t代码\r\n');
  assert.deepEqual(calls, [['clipboard:write-text', '  café 👩🏽‍💻\n\t代码\r\n']]);
  calls.length = 0;
  await bridge.backendClientState();
  assert.deepEqual(calls, [['backend-client:state']]);
  calls.length = 0;
  await bridge.taskBrowserFrameAck('scope', 1, 'tab', 'stream', 1);
  await bridge.taskBrowserFrameAck('scope', 1, 'tab', 'stream', 2, false);
  assert.deepEqual(calls, [['task-browser:frame-ack', 'scope', 1, 'tab', 'stream', 1], ['task-browser:frame-ack', 'scope', 1, 'tab', 'stream', 2, false]]);
  calls.length = 0;
  for (const [method, , args] of remote.calls) await bridge[method](...args);
  assert.deepEqual(calls, remote.calls.map(([, channel, args]) => [channel, ...args]));
  calls.length = 0;
  for (const [method, , args] of machines.calls) await bridge[method](...args);
  assert.deepEqual(calls, machines.calls.map(([, channel, args]) => [channel, ...args]));
  calls.length = 0;
  for (const [method, , args] of artefacts.calls) await bridge[method](...args);
  assert.deepEqual(calls, artefacts.calls.map(([, channel, args]) => [channel, ...args]));
  calls.length = 0;
  await bridge.taskTerminalCopyPort('scope', { taskId: 1, terminalId: 2, port: 8080 });
  assert.deepEqual(calls, [['task-terminal:copy-port', 'scope', { taskId: 1, terminalId: 2, port: 8080 }]]);
  const received = [];
  const stop = bridge.onThemeChanged((...args) => received.push(args));
  listeners.get('theme:changed')({ sender: 'private Electron object' }, 'dark');
  assert.deepEqual(received, [['dark']]);
  assert.equal(stop(), undefined, 'cleanup must not return an Electron emitter across the bridge');
  const presses = [];
  const stopTitleBar = bridge.onTitleBarPressed((...args) => presses.push(args));
  listeners.get('window:title-bar-pressed')({ sender: 'private Electron object' }, 'unexpected payload');
  assert.deepEqual(presses, [[]]);
  assert.equal(stopTitleBar(), undefined);
  calls.length = 0;
  await bridge.windowHidden();
  assert.deepEqual(calls, [['window:hidden']]);
  const visibility = [];
  const stopVisibility = bridge.onWindowHiddenChanged((...args) => visibility.push(args));
  listeners.get('window:hidden-changed')({ sender: 'private object' }, true);
  assert.deepEqual(visibility, [[true]]);
  stopVisibility();
  assert.equal(listeners.has('window:hidden-changed'), false);
  const stopBackend = bridge.onBackendChanged((...args) => received.push(args));
  listeners.get('backend:changed')({ sender: 'private Electron object' }, { phase: 'starting', version: 'abc' });
  assert.deepEqual(received[1], [{ phase: 'starting', version: 'abc' }]);
  stopBackend();
  const stopRemote = bridge.onEnvironmentChanged((...args) => received.push(args));
  const snapshot = { selection: { kind: 'local' } };
  listeners.get('environment:changed')({ sender: 'private object' }, snapshot);
  assert.deepEqual(received.at(-1), [snapshot]); stopRemote();
  const clientState = { revision: 1, scope: null };
  const stopClient = bridge.onBackendClientChanged((...args) => received.push(args));
  listeners.get('backend-client:changed')({ sender: 'private object' }, clientState);
  assert.deepEqual(received.at(-1), [clientState]); stopClient();
  const stopMachine = bridge.onMachineStateChanged((...args) => received.push(args));
  listeners.get('machines:changed')({ sender: 'private object' }, { revision: 4 });
  assert.deepEqual(received.at(-1), [{ revision: 4 }]); stopMachine();
  const windowInfo = { scopeId: 'scope', taskId: 1, tabId: 'tab', available: false };
  const stopWindow = bridge.onTaskBrowserWindowChanged((...args) => received.push(args));
  listeners.get('task-browser:window-changed')({ sender: 'private object' }, windowInfo);
  assert.deepEqual(received.at(-1), [windowInfo]); assert.equal(stopWindow(), undefined);
  const targetTask = { scopeId: 'scope', taskId: 1 };
  const stopReveal = bridge.onTaskBrowserRevealTask((...args) => received.push(args));
  listeners.get('task-browser:reveal-task')({ sender: 'private object' }, targetTask);
  assert.deepEqual(received.at(-1), [targetTask]); assert.equal(stopReveal(), undefined);
  assert.equal(listeners.size, 0);
});


test('a terminal view is a pair of functions, and its port stays in the preload', async () => {
  const code = await readFile(require.resolve('../dist/preload.js'), 'utf8'), posted = [], frames = [];
  const { port1, port2 } = new MessageChannel();
  let bridge;
  vm.runInNewContext(code, {
    exports: {}, process: { platform: 'darwin', isMainFrame: true }, MessageChannel: class { port1 = port1; port2 = port2; },
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }, ipcRenderer: { postMessage: (...args) => posted.push(args) } }),
  });
  const shown = { taskId: 1, terminalId: 2, generation: null, after: 0 };
  const view = bridge.taskTerminalView('scope', shown, frame => frames.push(frame));
  assert.deepEqual(Object.keys(view), ['send', 'close']);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[0].slice(0, 2))), ['task-terminal:view', ['scope', shown]]);
  assert.equal(posted[0][2][0], port2);
  const heard = new Promise(resolve => port2.once('message', resolve));
  view.send({ type: 'input', sequence: 1, data: 'ls' });
  assert.equal(await heard, '{"type":"input","sequence":1,"data":"ls"}');
  port2.postMessage(new Uint8Array([1, 2]));
  port2.postMessage(null);
  while (frames.length < 2) await setImmediate();
  assert.deepEqual([[...frames[0]], frames[1]], [[1, 2], null]);
  const closed = new Promise(resolve => port2.once('close', resolve));
  view.close();
  await closed;
});

test('editor subframes never receive the application bridge', async () => {
  const code = await readFile(require.resolve('../dist/preload.js'), 'utf8');
  let exposed = false;
  vm.runInNewContext(code, {exports:{},process:{platform:'darwin',isMainFrame:false},require:()=>({contextBridge:{exposeInMainWorld:()=>{exposed=true;}},ipcRenderer:{}})});
  assert.equal(exposed,false);
});
