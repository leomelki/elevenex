const { WebSocketServer } = require('ws');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { BrowserWindow } = require('electron');
const { BackendClient } = require('../dist/backend-client/client');
const { RemoteTaskBrowser } = require('../dist/browser/remote-task');

const until = async (predicate, what) => {
  const end = Date.now() + 5000;
  while (!predicate()) { assert.ok(Date.now() < end, 'Machine browser condition timed out: ' + (what ?? predicate)); await delay(10); }
};
const page = id => ({ id, title: 'Page', url: 'https://example.com/', by: 'you', driver: 'you', agentSessionId: null, generation: 1, loading: false, ready: true, canGoBack: false, error: null, errors: 0, width: 'full', theme: 'system', slowNetwork: false, waiting: false });

/** The engine's side of the contract, with tabs that are only described. */
async function machine(answer, hold = false) {
  const host = { tabs: [], connections: [], initials: 0, revision: 0 };
  const state = () => ({ taskId: 1, revision: ++host.revision, surfaceEpoch: 0, controlsFocus: 0, active: host.tabs[0]?.id ?? null, tabs: host.tabs, picked: null, picking: false, pickerMessage: null, feedback: false, ports: [], privacy: 'content-withheld' });
  const server = createServer((request, response) => {
    assert.equal(request.url, '/api/desktop-browser/runtime/tasks/1/initial', 'Everything else goes over the connection');
    host.initials++;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(state()));
  });
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    assert.equal(request.url, '/api/desktop-browser/runtime/tasks/1/stream');
    const accept = () => sockets.handleUpgrade(request, socket, head, ws => {
      host.connections.push(ws);
      ws.on('message', data => {
        const { id, method, body } = JSON.parse(data.toString());
        const reply = (result = state()) => ws.send(JSON.stringify({ id, result }));
        if (method === 'frame') {
          const metadata = Buffer.from(JSON.stringify({ id, sequence: body.after + 1, width: 800, height: 600 })), size = Buffer.alloc(4);
          size.writeUInt32BE(metadata.length);
          answer(method, body, () => ws.send(Buffer.concat([size, metadata, Buffer.from([255, 216, 255, 217])])));
        } else if (method !== 'cancel') answer(method, body, reply);
      });
      ws.send(JSON.stringify({ event: 'state', state: state() }));
    });
    if (hold) host.accept = accept; else accept();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const windows = [];
  const client = new BackendClient(() => ({ identity: 'machine-test', url: 'http://127.0.0.1:' + server.address().port, version: 'a'.repeat(40), headers: {}, environment: { kind: 'local' } }), () => undefined);
  host.browser = (deliver = () => undefined) => {
    const window = new BrowserWindow({ show: false });
    windows.push(window);
    client.attach(window.webContents.id);
    const scope = client.state(window.webContents.id).scope.id;
    return new RemoteTaskBrowser(scope, 1, window, client, () => undefined, () => true, () => undefined, deliver, {}, false);
  };
  host.companion = () => { const window = new BrowserWindow({ show: false }); windows.push(window); return window; };
  host.close = async () => {
    client.dispose();
    for (const window of windows) window.destroy();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  };
  return host;
}
const layout = (epoch, sequence) => ({ surfaceEpoch: epoch, sequence, visible: true, inputReady: true, reducedMotion: false, ownerGeneration: 1, bounds: { x: 0, y: 0, width: 800, height: 600 } });

/** Real main adapter and transport with a deterministic machine. Chromium has its own tests in apps/browser-host. */
module.exports = async function machineBrowserSmoke() {
  await startupSmoke();
  await displaySmoke();
  await takenSmoke();
  console.log('Machine browser smoke passed: one connection per task, independent presentations, last-display cleanup and handing over.');
};

async function displaySmoke() {
  const first = randomUUID(), second = randomUUID(), frames = [], layouts = [];
  const host = await machine((method, body, reply) => { if (method === 'layout') layouts.push(body); reply(); });
  host.tabs = [page(first), page(second)];
  const browser = host.browser(frame => frames.push(frame));
  try {
    await browser.restore(); browser.position(layout(browser.snapshot().surfaceEpoch, 1));
    await until(() => frames.some(frame => frame.tabId === first));
    browser.detachTab(second, host.companion());
    browser.positionDetached(second, layout(browser.detachedSnapshot(second).surfaceEpoch, 1));
    await until(() => frames.some(frame => frame.tabId === second));
    assert.equal(host.connections.length, 1, 'Companions must share the connection of the task');
    browser.suspend(); await until(() => layouts.some(item => item.visible === false && !item.tabId));
    assert.equal(host.connections[0].readyState, 1, 'A visible companion keeps it');
    assert.equal(browser.detachedSurfaces(second)[0].visible, true);
    browser.returnTab(second); browser.maintain();
    await until(() => host.connections[0].readyState === 3, 'the connection is closed with the last display');
    assert.equal(layouts.find(item => item.tabId === second).sequence, 1, 'Every display counts for itself');
  } finally { browser.destroy(); await host.close(); }
}

async function takenSmoke() {
  const host = await machine((_method, _body, reply) => reply());
  host.tabs = [page(randomUUID())];
  const browser = host.browser();
  try {
    await browser.restore(); browser.position(layout(browser.snapshot().surfaceEpoch, 1));
    await until(() => browser.snapshot().connection.phase === 'ready');
    host.connections[0].close(4001, 'taken');
    await until(() => browser.snapshot().connection.phase === 'blocked');
    await delay(1500);
    assert.equal(host.connections.length, 1, 'It is not taken back by itself');
    await browser.refresh();
    browser.position(layout(browser.snapshot().surfaceEpoch, 2));
    await until(() => host.connections.length === 2 && browser.snapshot().connection.phase === 'ready');
    // A lost connection is made again.
    host.connections[1].terminate();
    await until(() => host.connections.length === 3 && browser.snapshot().connection.phase === 'ready');
  } finally { browser.destroy(); await host.close(); }
}

async function startupSmoke() {
  const tabId = randomUUID();
  let commands = 0, frames = 0, answer;
  const host = await machine((method, body, reply) => {
    if (method === 'frame') frames++;
    if (method !== 'command') { reply(); return; }
    commands++;
    assert.equal(body.kind, 'new-tab');
    host.tabs = [{ ...page(tabId), title: 'New tab', url: '', ready: false }];
    // A blank tab has no page geometry. Hold the reply across maintenance
    // just as a slow SSH round trip can outlast the desktop watchdog.
    answer = reply;
  }, true);
  const browser = host.browser();
  let command, refresh;
  try {
    await browser.restore();
    // The renderer automatically creates its first blank tab before geometry
    // and the private socket are necessarily ready. Hold the actual upgrade.
    command = browser.command({ kind: 'new-tab' });
    await until(() => host.accept, 'an upgrade');
    refresh = browser.refresh();
    assert.equal(commands, 0, 'No command is dispatched before the channel is ready');
    host.accept();
    await until(() => answer, 'the command');
    browser.maintain();
    assert.equal(browser.snapshot().connection.phase, 'ready');
    answer();
    const opened = await command;
    await refresh;
    browser.maintain();
    assert.equal(opened.active, tabId);
    assert.equal(browser.snapshot().connection.phase, 'ready');
    assert.equal(host.connections.length, 1, 'Refreshing metadata meanwhile does not make another connection');
    assert.equal(commands, 1, 'Startup sends the command exactly once');
    browser.position(layout(browser.snapshot().surfaceEpoch, 1));
    await delay(50);
    assert.equal(frames, 0, 'Blank tabs never hold a pixel request or its deadline');
  } finally {
    browser.destroy();
    await Promise.allSettled([command, refresh]);
    await host.close();
  }
}
