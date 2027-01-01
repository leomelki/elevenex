const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { BackendClient } = require('../dist/backend-client/client');
const { DesktopClientSessions } = require('../dist/backend-client/client-sessions');
const { BackendGateway } = require('../dist/backend-client/gateway');
const { CodeFrameRouter } = require('../dist/code/frame-router');
const { APP_ORIGIN, BACKEND_ORIGIN, contentSecurityPolicy } = require('../dist/security');

const token = 'b'.repeat(64);

function issueSession(res) {
  const issuedAt = Date.now();
  res.setHeader('Date', new Date(issuedAt).toUTCString());
  return res.end(JSON.stringify({ token, expiresAt: issuedAt + 900_000 }));
}

async function setup(context, serve = () => assert.fail('Unexpected upstream request'), {
  origin = APP_ORIGIN, sessions = { resolve: async () => ({ token, expiresAt: Date.now() + 900_000 }), reject() {}, dispose() {} }, local = false,
} = {}) {
  const server = createServer(serve);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const target = {
    url: 'http://127.0.0.1:' + server.address().port, version: 'a'.repeat(40),
    identity: 'fixture',
    headers: local ? { 'X-Elevenex-Key': 'private' } : { Authorization: 'Bearer fixture' },
    environment: local ? { kind: 'local' } : { kind: 'remote', hostId: 'fixture' },
  };
  let resolutions = 0;
  const client = new BackendClient(() => { resolutions++; return { ...target }; }, () => {});
  const webContents = { id: 1, mainFrame: {}, isDestroyed: () => false };
  client.attach(1);
  client.attach(2);
  const scope = client.state(1).scope.id;
  const finished = [];
  const gateway = new BackendGateway(client,
    (frame, sender) => frame === sender.mainFrame, origin,
    (...args) => finished.push(args), sessions ?? new DesktopClientSessions(client, () => ({ role: 'workspace' })));
  let admit, handle, fail;
  const session = {
    protocol: { handle: (_scheme, fn) => { handle = fn; }, unhandle: () => {} },
    webRequest: {
      onBeforeRequest: (...args) => { admit = args.at(-1); },
      onErrorOccurred: (...args) => { fail = args.at(-1); },
    },
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
  };
  const router = new CodeFrameRouter(session, origin === APP_ORIGIN ? undefined : origin, undefined, gateway);
  context.after(() => {
    router.dispose();
    assert.equal(admit, null);
    assert.equal(fail, null);
    client.dispose();
    server.close();
    server.closeAllConnections();
  });
  let id = 0;
  function request(path = 'info', options = {}) {
    const url = BACKEND_ORIGIN + '/' + scope + '/' + randomUUID() + '/api/' + path;
    const browser = new globalThis.Request(url, options);
    const details = {
      id: ++id, url, method: browser.method, initiatorOrigin: origin, resourceType: 'xhr',
      webContents, webContentsId: webContents.id, frame: webContents.mainFrame,
      uploadData: options.body ? [{ bytes: Buffer.from(options.body) }] : [],
    };
    return {
      allowed(overrides) {
        let allowed;
        admit({ ...details, ...overrides }, ({ cancel }) => { allowed = !cancel; });
        return allowed;
      },
      read: () => handle(browser),
      cancel: () => fail(details),
    };
  }
  return { client, request, scope, finished, target, resolutions: () => resolutions };
}

test('only a trusted main frame can use a current per-window route once', async context => {
  const { client, request } = await setup(context);
  const read = request();
  for (const bad of [
    { resourceType: 'subFrame' }, { resourceType: 'script' }, { frame: {} },
    { initiatorOrigin: undefined }, { initiatorOrigin: 'https://other.invalid' },
    { webContents: undefined }, { webContentsId: 2 },
    { uploadData: [{ file: '/secret' }] }, { uploadData: [{ bytes: Buffer.from('unexpected') }] },
  ]) assert.equal(read.allowed(bad), false);
  const other = { id: 2, mainFrame: {}, isDestroyed: () => false };
  assert.equal(read.allowed({ webContentsId: 2, webContents: other, frame: other.mainFrame }), false);
  const undeclared = request('desktop-workspace/projects', { method: 'POST', body: '{}' });
  assert.equal(undeclared.allowed({ uploadData: [] }), true);
  assert.equal((await undeclared.read()).status, 400);
  // What a path means is the engine's to say. Whether it is a path of the engine is said here.
  for (const path of ['desktop-workspace/tasks/1%2freview/files', '../health', 'info/', 'info#x']) assert.equal(request(path).allowed(), false, path);
  assert.equal(request('desktop-workspace/projects', { method: 'POST', body: 'x'.repeat(2 ** 21 + 1) }).allowed(), false);
  assert.equal((await read.read()).status, 403);
  assert.equal(read.allowed(), true);
  assert.equal(read.allowed(), false);
  client.reset(1);
  assert.equal((await read.read()).status, 403);
  assert.equal(read.allowed(), false);
});

test('renderer HTTP capacity is separate from streams and clears with its owner', async context => {
  const { client, request, scope } = await setup(context);
  const pending = Array.from({ length: 64 }, () => request());
  for (const read of pending) assert.equal(read.allowed(), true);
  assert.equal(request().allowed(), false);
  const stream = client.lease(1, scope);
  assert.equal(stream.ok, true);
  pending[0].cancel();
  assert.equal(request().allowed(), true);
  client.detach(1);
  assert.equal(stream.value.signal.aborted, true);
  assert.equal((await pending[1].read()).status, 403);
});

test('confined JSON uses the selected credential and strips untrusted headers, errors and redirects', async context => {
  const calls = [];
  const dev = 'http://127.0.0.1:4300';
  const { request } = await setup(context, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (req.url.endsWith('/restore')) {
      res.writeHead(307, { location: '/api/info' });
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    res.setHeader('set-cookie', 'private=1');
    if (req.url.endsWith('/delete')) {
      res.statusCode = 409;
      return res.end(JSON.stringify({ code: 'active-tasks', message: 'Close its tasks first.', trace: 'private' }));
    }
    if (req.url.endsWith('/archive')) {
      res.statusCode = 503;
      return res.end(JSON.stringify({ code: 'Not A Code', message: 'odd\u202etext' }));
    }
    res.write('{"ok"');
    res.end(':true}');
  }, { origin: dev });
  const change = request('desktop-workspace/projects/1', {
    method: 'PATCH', body: '{"name":"example"}',
    headers: { 'Content-Type': 'application/json', Authorization: 'forged', Cookie: 'bad', 'X-Elevenex-Key': 'forged' },
  });
  assert.equal(change.allowed(), true);
  const response = await change.read();
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get('access-control-allow-origin'), dev);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(calls[0].headers.authorization, 'Bearer fixture');
  assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers['x-elevenex-key'], undefined);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, '/api/client/v1/desktop-workspace/projects/1');
  assert.equal(calls[0].headers['x-elevenex-client-token'], token);
  assert.equal(calls[0].body, '{"name":"example"}');
  assert.equal((await change.read()).status, 403);
  const deletion = request('desktop-workspace/projects/1/delete', { method: 'POST' });
  assert.equal(deletion.allowed(), true);
  const conflict = await deletion.read();
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { code: 'active-tasks', message: 'Close its tasks first.' });
  const odd = request('desktop-workspace/projects/1/archive', { method: 'POST' });
  assert.equal(odd.allowed(), true);
  const failed = await odd.read();
  assert.deepEqual([failed.status, await failed.text()], [503, '']);
  const redirect = request('desktop-workspace/projects/1/restore', { method: 'POST' });
  assert.equal(redirect.allowed(), true);
  assert.equal((await redirect.read()).type, 'error');
  assert.equal(calls.length, 4);
  assert.match(contentSecurityPolicy(), /connect-src 'self' https:\/\/backend\.elevenex\.invalid;/);
});

test('bounded responses and task retirement require a matching successful finish', async context => {
  const { scope, request, finished } = await setup(context, (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('info')) {
      res.write('"');
      return res.end('x'.repeat(28 * 1024 * 1024) + '"');
    }
    res.end(JSON.stringify({ id: 1, state: 'finished' }));
  });
  const oversized = request();
  assert.equal(oversized.allowed(), true);
  await assert.rejects((await oversized.read()).json());
  for (const id of [1, 2]) {
    const finish = request('desktop-workspace/tasks/' + id + '/finish', { method: 'POST' });
    assert.equal(finish.allowed(), true);
    assert.equal((await finish.read()).status, 200);
  }
  assert.deepEqual(finished, [[1, scope, 1]]);
});

test('only a matching close receipt retires the submitted goal and linked browsers', async context => {
  let closedTasks = [9, 10, 4];
  const { scope, request, finished } = await setup(context, (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ task: 4, closedTasks }));
  });
  const send = async action => {
    const call = request('desktop-workspace/leads', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 4, command: { action, children: [9, 10] } }) });
    assert.equal(call.allowed(), true);
    return (await call.read()).status;
  };
  assert.equal(await send('reopen'), 200);
  assert.deepEqual(finished, []);
  closedTasks = [9, 999, 4];
  assert.equal(await send('close'), 0);
  assert.deepEqual(finished, []);
  closedTasks = [9, 10, 4];
  assert.equal(await send('close'), 200);
  assert.deepEqual(finished, [[1, scope, 9], [1, scope, 10], [1, scope, 4]]);
});

test('Chromium cancellation and scope replacement interrupt live responses independently', { timeout: 5000 }, async context => {
  const { request, client } = await setup(context, (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.write('{"version":');
  });
  const first = request(), second = request();
  for (const read of [first, second]) assert.equal(read.allowed(), true);
  const [a, b] = await Promise.all([first.read(), second.read()]);
  const left = a.json(), right = b.json();
  first.cancel();
  await assert.rejects(left);
  client.reset(1);
  await assert.rejects(right);
});

test('one grant covers JSON and SSE, without a list of the engine\'s routes', async context => {
  const calls = [];
  const cursor = randomUUID() + ':2:9';
  const { request, scope, resolutions } = await setup(context, (req, res) => {
    if (req.method !== 'DELETE') calls.push(req.url);
    assert.equal(req.headers.authorization, 'Bearer fixture');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/desktop-client/sessions') {
      if (req.method === 'DELETE') return res.writeHead(204).end();
      return issueSession(res);
    }
    assert.equal(req.headers.origin, 'app://elevenex');
    assert.equal(req.headers['x-elevenex-client-scope'], scope);
    assert.equal(req.headers['x-elevenex-client-token'], token);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers['accept-encoding'], req.method === 'GET' ? 'gzip' : 'identity');
    if (req.url === '/api/client/v1/next-feature') {
      res.setHeader('content-encoding', 'gzip');
      return res.end(gzipSync('{"ok":true}'));
    }
    if (req.url === '/api/client/v1/desktop-workspace/tasks/1/sessions/2/chat/events') {
      assert.equal(req.headers['last-event-id'], cursor);
      res.setHeader('content-type', 'text/event-stream');
      return res.end('event: chat\n\n');
    }
    res.writeHead(401).end();
  }, { sessions: null });
  const json = request('next-feature', { headers: { 'x-elevenex-client-token': 'forged' } });
  const events = request('desktop-workspace/tasks/1/sessions/2/chat/events', {
    headers: { Accept: 'text/event-stream', 'Last-Event-ID': cursor },
  });
  assert.equal(json.allowed(), true);
  assert.equal(events.allowed(), true);
  const [a, b] = await Promise.all([json.read(), events.read()]);
  assert.equal(a.headers.has('content-encoding'), false);
  assert.deepEqual(await a.json(), { ok: true });
  assert.equal(await b.text(), 'event: chat\n\n');
  const before = resolutions();
  const denied = request('desktop-workspace/projects', { method: 'POST' });
  assert.equal(denied.allowed(), true);
  assert.equal((await denied.read()).status, 401);
  assert.equal(resolutions() - before, 2, 'validate the target at admission and again before dispatch');
  const subsequent = request('next-feature');
  assert.equal(subsequent.allowed(), true);
  assert.equal((await subsequent.read()).status, 403);
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1), '/api/client/v1/desktop-workspace/projects');
});

test('a change that is called off before its credential arrives is never sent', async context => {
  let complete;
  const { request } = await setup(context, () => assert.fail('Unexpected upstream request'), { sessions: {
    resolve: () => new Promise(resolve => { complete = resolve; }), dispose() {},
  } });
  const write = request('desktop-workspace/projects', { method: 'POST' });
  assert.equal(write.allowed(), true);
  const pending = write.read();
  write.cancel();
  complete({ token, expiresAt: 0 });
  assert.equal((await pending).type, 'error');
});

test('a target switch after admission invalidates a warm request before it can dispatch', async context => {
  const calls = [];
  const { request, target } = await setup(context, (req, res) => {
    calls.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/desktop-client/sessions') {
      if (req.method === 'DELETE') return res.writeHead(204).end();
      return issueSession(res);
    }
    assert.equal(req.headers['x-elevenex-key'], undefined);
    assert.equal(req.headers['accept-encoding'], 'identity');
    res.end('{}');
  }, { sessions: null, local: true });
  const initial = request();
  assert.ok(initial.allowed());
  await (await initial.read()).json();
  const write = request('desktop-workspace/projects', { method: 'POST' });
  assert.ok(write.allowed());
  target.identity = 'other';
  const reply = await write.read();
  assert.equal(reply.status, 403);
  assert.equal(calls.includes('/api/client/v1/desktop-workspace/projects'), false);
});
