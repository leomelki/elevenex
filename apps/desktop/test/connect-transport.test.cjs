const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer, connect } = require('node:net');
const { createServer: httpServer } = require('node:http');
const { WebSocket, WebSocketServer } = require('ws');
const { openDesktop, serveDesktop } = require('../dist/connect/transport');
const { Wire, SocketChannels } = require('../dist/remote/wire');

const version = 'b'.repeat(40);
const access = 'e'.repeat(64);
const timeout = { timeout: 8000 };

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    for (const socket of sockets) socket.destroy();
  }));
  return server.address().port;
}

async function pair(t) {
  const server = createServer();
  const port = await listen(t, server);
  const accepted = once(server, 'connection');
  const client = connect(port, '127.0.0.1');
  t.after(() => client.destroy());
  const [host] = await accepted;
  return { client, host };
}

async function engine(t, service) {
  const port = await listen(t, service);
  const subscriptions = new Set();
  let state = { phase: 'ready', version, url: 'http://127.0.0.1:' + port };
  const backend = {
    start: async () => state,
    snapshot: () => state,
    codeAccess: () => access,
    subscribe: fn => { subscriptions.add(fn); return () => subscriptions.delete(fn); },
  };
  return {
    port, subscriptions,
    restart() {
      state = { phase: 'starting', version };
      for (const fn of subscriptions) fn(state);
    },
    async open() {
      const { client, host } = await pair(t);
      const received = [];
      client.on('data', chunk => received.push(chunk));
      host.on('data', chunk => received.push(chunk));
      serveDesktop(host, backend);
      const transport = await openDesktop(client, new AbortController().signal);
      t.after(() => transport.close());
      const forward = await transport.forward(0, 0);
      return { transport, host, received, headers: { authorization: forward.authorization }, url: 'http://127.0.0.1:' + forward.port };
    },
  };
}

test('Connect authenticates the local API and applies host authority only to trusted engine routes', timeout, async t => {
  const observed = [];
  const desktop = await engine(t, httpServer((request, response) => {
    observed.push(request.headers);
    response.end('ok');
  }));
  const { transport, url, headers, received } = await desktop.open();
  assert.deepEqual(await transport.health(AbortSignal.timeout(3000)), { ready: true, instance: transport.instance });
  assert.ok(transport.receivedAt() > 0);
  assert.equal((await fetch(url + '/api/code-workspaces/1')).status, 403);
  assert.equal(observed.length, 0);
  for (const [path, authorized, method = 'GET'] of [
    ['/api/code-workspaces/1', true],
    ['/api/task-apps/2', true],
    ['/api/desktop-workspace/tasks/3/artefacts/item/versions?after=1', true],
    ['/api/desktop-browser/runtime/tasks/3/frame?tabId=abc&after=0', true],
    ['/api/desktop-workspace/revision?after=0', true],
    ['/api/mcp-auth-proxy/9999/', false],
    ['/api/plannotator/proxy/9999/', false],
    ['/api/info', true],
    ['/api/info?redirect=other', false],
    ['/api/info', false, 'POST'],
    ['/api/desktop-client/sessions', true, 'POST'],
    ['/api/desktop-client/sessions', true, 'DELETE'],
    ['/api/desktop-client/sessions', false],
    ['/api/desktop-client/sessions?redirect=other', false, 'POST'],
    ['/api/desktop-client/sessions/proxy', false, 'DELETE'],
  ]) {
    const response = await fetch(url + path, { method, headers: { ...headers, 'x-elevenex-app-access': 'spoof', 'x-elevenex-code-access': 'spoof' } });
    assert.equal(await response.text(), 'ok');
    const actual = observed.at(-1);
    assert.equal(actual.authorization, undefined);
    assert.equal(actual['x-elevenex-app-access'], undefined);
    assert.equal(actual['x-elevenex-code-access'], authorized ? access : undefined);
  }
  assert.equal(Buffer.concat(received).includes(access), false);
  assert.equal((await transport.forward(desktop.port, 0)).reachable, false);
});

test('Connect carries WebSocket upgrades and binary streams, then retires the listener and engine lease on restart', timeout, async t => {
  const service = httpServer();
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  service.on('upgrade', (req, socket, head) => {
    if (req.headers['x-elevenex-code-access'] !== access || req.headers.authorization) return socket.destroy();
    sockets.handleUpgrade(req, socket, head, ws => ws.on('message', data => ws.send(data)));
  });
  t.after(() => sockets.close());
  const desktop = await engine(t, service);
  const { transport, url, headers } = await desktop.open();
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/desktop-terminal/v1?agentTerminals=1&taskId=1&terminalId=2&after=0', { headers });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  const payload = Buffer.alloc(2 * 1024 * 1024, 0xad);
  ws.send(payload);
  assert.ok((await once(ws, 'message'))[0].equals(payload));
  const closed = once(ws, 'close');
  desktop.restart();
  await Promise.all([closed, transport.exited]);
  await transport.close();
  assert.equal(desktop.subscriptions.size, 0);
  await assert.rejects(transport.forward(0, 0));
  await assert.rejects(fetch(url + '/api/info', { headers }));
});

test('Connect grants explicit service and SOCKS forwards, with no exposure of engine credentials', timeout, async t => {
  const service = await listen(t, createServer(socket => socket.pipe(socket)));
  const desktop = await engine(t, httpServer());
  const { transport } = await desktop.open();
  const forward = await transport.forward(service, 0);
  assert.equal(forward.reachable, true);
  assert.equal(forward.authorization, null);
  const client = connect(forward.port, '127.0.0.1');
  t.after(() => client.destroy());
  client.write('test');
  assert.equal(String((await once(client, 'data'))[0]), 'test');
  const allowed = [];
  const proxy = await transport.browserProxy((host, port) => allowed.push([host, port]));
  const browser = connect(proxy.port, '127.0.0.1');
  t.after(() => browser.destroy());
  browser.write(Buffer.from([5, 1, 0]));
  assert.deepEqual((await once(browser, 'data'))[0], Buffer.from([5, 0]));
  browser.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, service >> 8, service & 255]));
  assert.equal((await once(browser, 'data'))[0][1], 0);
  browser.write('browser');
  assert.equal(String((await once(browser, 'data'))[0]), 'browser');
  assert.deepEqual(allowed, [['127.0.0.1', service]]);
  await Promise.all([proxy.close(), forward.close()]);
});

test('a stream loss never replays an interrupted POST and old loopback credentials do not follow a reconnect', timeout, async t => {
  const mutations = [];
  let drop;
  const desktop = await engine(t, httpServer((req, res) => {
    if (req.method === 'POST') { mutations.push(req.url); drop(); }
    else res.end('ready');
  }));
  const first = await desktop.open();
  drop = () => first.host.destroy();
  await assert.rejects(fetch(first.url + '/api/desktop-workspace/tasks/1/prompt', { headers: first.headers, method: 'POST', body: 'once' }));
  await first.transport.exited;
  const next = await desktop.open();
  assert.equal((await fetch(next.url + '/api/info', { headers: first.headers })).status, 403);
  assert.equal(await (await fetch(next.url + '/api/info', { headers: next.headers })).text(), 'ready');
  assert.deepEqual(mutations, ['/api/desktop-workspace/tasks/1/prompt']);
});

test('Connect cancels startup, closes malformed peers and disposes a failed engine', timeout, async t => {
  for (const outcome of ['abort', 'malformed', 'failed']) {
    const { client, host } = await pair(t);
    const cancel = new AbortController();
    const opening = openDesktop(client, cancel.signal);
    if (outcome === 'abort') cancel.abort();
    if (outcome === 'malformed') host.write('invalid\n');
    if (outcome === 'failed') serveDesktop(host, { start: async () => ({ phase: 'failed' }), codeAccess: () => undefined });
    await assert.rejects(opening);
    assert.equal(client.destroyed, true);
  }
});

test('a raw service forward cannot reach the engine or reuse a retired channel ID', timeout, async t => {
  const service = httpServer();
  const port = await listen(t, service);
  const status = { phase: 'ready', version, url: 'http://127.0.0.1:' + port };
  const { host, client } = await pair(t);
  serveDesktop(host, { start: async () => status, snapshot: () => status, codeAccess: () => access, subscribe: () => () => {} });
  const peer = new Wire(client, client);
  await once(peer, 'message');
  peer.send({ type: 'open', id: 1, port });
  assert.deepEqual((await once(peer, 'message'))[0], { type: 'error', id: 1 });
  peer.send({ type: 'open', id: 1, port: 0 });
  await once(peer, 'closed');
  assert.equal(await new Promise(resolve => service.getConnections((_, count) => resolve(count))), 0);
});

test('headless Connect peers use the private runtime listener and viewer capability', timeout, async t => {
  const service = await listen(t, httpServer((req, res) => res.end(req.headers['x-elevenex-app-access'] === access ? 'ready' : 'denied')));
  const { client, host } = await pair(t);
  const peer = new Wire(host, host);
  const sockets = new SocketChannels(peer);
  peer.on('message', frame => {
    if (frame.type === 'probe') peer.send({ type: 'probed', id: frame.id, available: true });
    if (frame.type === 'open') sockets.accept(frame.id, service, '');
  });
  peer.send({ type: 'hello', version, instance: 'headless', ready: true, appViewerAccess: access, agentForwarding: false });
  const transport = await openDesktop(client, new AbortController().signal);
  t.after(() => transport.close());
  const forward = await transport.forward(0, 0);
  const url = 'http://127.0.0.1:' + forward.port;
  const headers = { authorization: forward.authorization };
  assert.equal(await (await fetch(url + '/api/task-apps/1', { headers })).text(), 'ready');
  assert.equal(await (await fetch(url + '/api/info', { headers })).text(), 'denied');
});
