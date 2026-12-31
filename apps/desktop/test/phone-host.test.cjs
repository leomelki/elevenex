const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { symlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { gzipSync } = require('node:zlib');
const { WebSocketServer } = require('ws');
const { certificate, handset, host, loopback, profile } = require('./phone-fixture.cjs');
const { readPhoneSettings } = require('../dist/phone/config');
const { RemoteConnection } = require('../dist/remote/connection');
const { APP_ORIGIN } = require('../dist/security');

const engineKey = 'a'.repeat(64), version = 'b'.repeat(40), token = 'c'.repeat(64);
const workspace = '/api/desktop-workspace', task = workspace + '/tasks/4';
const terminal = task + '/terminals', browser = '/api/desktop-browser/runtime/tasks/4';
const generation = randomUUID();
const row = { id: 2, taskId: 4, generation, title: 'Shell', status: 'running', alive: true,
  cwd: '/task', services: [], canRerun: false, integration: 'active', unread: false };
const state = { taskId: 4, tabs: [], active: null, picked: null, picking: false, pickerMessage: null, feedback: false,
  revision: 1, controlsFocus: 0, surfaceEpoch: 0, ports: [], privacy: 'content-withheld' };
const json = (res, value, status = 200, headers = {}) =>
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
const deadline = () => ({ signal: AbortSignal.timeout(5000) });
const wrongCode = code => code === '10000000' ? '20000000' : '10000000';

async function fixture(t, options = {}) {
  const calls = [], sessions = [], revoked = [], sockets = [];
  const machineId = randomUUID();
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const captured = {
      url: req.url, headers: req.headers, method: req.method,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
    };
    if (req.url === '/api/info') return json(res, { backendSha: version, machineId });
    if (req.url === '/api/desktop-client/sessions') {
      if (req.method === 'DELETE') {
        revoked.push(captured);
        upstream.emit('revoked');
        return res.writeHead(204).end();
      }
      sessions.push(captured);
      if (options.waitForSession && sessions.length === 1) return options.waitForSession(res);
      return json(res, { token, expiresAt: Date.now() + 900_000 });
    }
    calls.push(captured);
    if (req.url.startsWith(workspace + '/terminal-owners/')) {
      json(res, { accepted: true });
      upstream.emit('terminals-ended');
      return;
    }
    if (options.answer) return options.answer(captured, res);
    return json(res, { ok: true });
  });
  const wss = new WebSocketServer({ server: upstream, perMessageDeflate: false });
  wss.on('connection', (ws, req) => { sockets.push({ ws, req }); ws.on('error', () => undefined); });
  upstream.listen(0, loopback);
  await once(upstream, 'listening');
  const target = {
    identity: 'fixture', url: 'http://' + loopback + ':' + upstream.address().port, version,
    headers: options.remote ? { Authorization: 'Bearer tunnel' } : { 'X-Elevenex-Key': engineKey },
    environment: options.remote ? { kind: 'remote', hostId: 'private' } : { kind: 'local' },
  };
  let context;
  t.after(async () => {
    await context?.phone.stop();
    for (const { ws } of sockets) ws.terminate();
    wss.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  context = await host(t, target, options);
  return { ...context, target, upstream, calls, sessions, revoked, wss, sockets, machineId };
}

async function refusedSocket(ws) {
  ws.on('error', () => undefined);
  const [request, response] = await once(ws, 'unexpected-response', deadline());
  response.resume();
  request.destroy();
  return response.statusCode;
}

test('configuration requires an exact HTTPS origin, one local interface and the matching certificate and key', async t => {
  const { address, file, settings, folder } = await profile(t);
  assert.equal(settings.listen, loopback);
  const other = join(folder, 'other.pem');
  await writeFile(other, certificate().key, { mode: 0o600 });
  const read = async patch => {
    await writeFile(file, JSON.stringify({ ...address, ...patch }));
    return readPhoneSettings(file);
  };
  for (const patch of [
    { origin: 'http://127.0.0.1' }, { origin: 'https://127.0.0.1/' }, { origin: 'https://user:pw@127.0.0.1' },
    { origin: 'https://example.test' }, { origin: 'https://localhost:443' }, { origin: 'https://localhost#fragment' },
    { origin: 'https://localhost?param=1' }, { origin: 'https://*.test' }, { listen: '0.0.0.0' },
    { listen: '::' }, { listen: '198.51.100.1' }, { listen: 'localhost' }, { port: 0 }, { port: 65536 },
    { secret: true }, { privateKey: other }, { certificate: '../cert.pem' }, { privateKey: address.certificate },
  ]) await assert.rejects(read(patch));
  const privateProxy = await read({ origin: 'https://localhost', port: 7443 });
  assert.equal(privateProxy.listen, loopback);
  assert.equal(privateProxy.port, 7443);
});

test('the only HTML is the nonce-bearing shell, including history fallback, with no CORS, secrets or traversal', async t => {
  const f = await fixture(t);
  const index = await f.ask('/');
  assert.equal(index.status, 200);
  const nonce = /ngCspNonce="([^"]+)"/.exec(index.body)[1];
  assert.ok(nonce && !index.body.includes('__ELEVENEX_PHONE_NONCE__'));
  assert.ok(index.headers['content-security-policy'].includes("'nonce-" + nonce + "'"));
  assert.ok(index.headers['content-security-policy'].includes(f.settings.origin.replace('https:', 'wss:')));
  assert.doesNotMatch(index.headers['content-security-policy'], /unsafe|backend\.elevenex|\*/);
  assert.equal(index.headers['access-control-allow-origin'], undefined);
  assert.equal(index.headers['cache-control'], 'no-store');
  assert.equal(index.headers['referrer-policy'], 'no-referrer');
  assert.equal(index.headers['x-frame-options'], 'DENY');
  const next = await f.ask('/desk/project/4');
  assert.equal(next.status, 200);
  assert.ok(!next.body.includes(nonce) && !next.body.includes(f.phone.code));
  assert.equal((await f.ask('/app.js')).body, 'void 0;');
  assert.equal((await f.ask('/manifest.webmanifest')).headers['content-type'], 'application/manifest+json');
  assert.equal((await f.ask('/', { method: 'HEAD' })).body, '');
  await writeFile(join(f.folder, 'escape.js'), 'secret');
  await symlink(f.folder, join(f.assets, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const path of ['/linked/escape.js', '/api/info', '/..%2fescape.js', '/../escape.js', '/%2e%2e/escape.js',
    '/missing.js', '/file.html', '/key.pem', '/app.js.map', '//127.0.0.1/', '/phone']) {
    assert.ok((await f.ask(path)).status >= 400, path);
  }
  // The fixture certificate covers both names. Only one is this origin.
  assert.equal((await f.ask('/', { headers: { Host: 'localhost:' + f.settings.port } })).status, 403);
  await assert.rejects(f.ask('/', { headers: { Host: 'wrong.test' } }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.deepEqual(f.calls, []);
});

test('pairing is host-initiated, one-use, confirmed once and never grants by code alone', async t => {
  let answer;
  const decision = new Promise(resolve => { answer = resolve; });
  let seen;
  const asked = new Promise(resolve => { seen = resolve; });
  const f = await fixture(t, { confirm() { seen(); return decision; } });
  const code = f.phone.code;
  assert.ok(/^\d{8}$/.test(code));
  assert.equal((await f.ask('/phone/open', { json: {} })).status, 401);
  assert.equal((await f.pair(wrongCode(f.phone.code))).status, 401);
  for (const name of ['', 'A\nB', 'a\u202eb', 'x'.repeat(65)]) assert.equal((await f.pair(f.phone.code, name)).status, 400);
  const pending = f.pair(code);
  await asked;
  assert.equal(f.phone.waiting.aborted, true);
  assert.ok(!f.phone.code);
  assert.equal((await f.pair(code, 'Other')).status, 401);
  assert.equal((await f.ask('/phone/open', { json: {} })).status, 401);
  answer(true);
  const reply = await pending;
  assert.equal(reply.status, 204);
  assert.equal(reply.body, '');
  assert.ok(/^__Host-elevenex-phone=[\w-]{43}; Secure; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/.test(reply.headers['set-cookie'][0]));
  assert.equal((await f.pair(code)).status, 401);
  assert.deepEqual(f.confirmations, ['Test handset']);
  const lease = await f.open();
  assert.equal(lease.name, 'Isolated machine');
  assert.equal(lease.scope.backendSha, version);
  assert.notEqual(lease.scope.id, f.scopeId);
  assert.match(lease.machineId, /^[0-9a-f]{64}$/);
  assert.notEqual(lease.machineId, f.machineId);
  assert.deepEqual(f.sessions[0].body, { scopeId: lease.scope.id, role: 'workspace' });
  assert.equal(f.sessions[0].headers['x-elevenex-key'], engineKey);
  for (const secret of [token, engineKey, f.machineId, f.device.cookie]) assert.ok(!JSON.stringify(lease).includes(secret));
});

test('the fifth failed code consumes this whole invitation, even across connections', async t => {
  const f = await fixture(t);
  const code = f.phone.code;
  for (let i = 0; i < 5; i++) assert.equal((await f.pair(wrongCode(code))).status, i === 4 ? 429 : 401);
  assert.equal(f.phone.waiting.aborted, true);
  assert.equal((await f.pair(code)).status, 401);
  assert.deepEqual(f.confirmations, []);
});

test('denial or the loss of a waiting handset burns the code and cannot be answered late', async t => {
  const denied = await fixture(t, { confirm: async () => false });
  assert.equal((await denied.pair(denied.phone.code)).status, 401);
  assert.equal(denied.phone.ended.aborted, true);
  const disconnect = new AbortController();
  const f = await fixture(t, { confirm(_name, signal) {
    disconnect.abort();
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(true), { once: true }));
  } });
  const ended = once(f.phone.ended, 'abort', deadline());
  await assert.rejects(f.pair(f.phone.code, 'Phone', { signal: disconnect.signal }));
  await ended;
  assert.equal(f.sessions.length, 0);
});

test('rejects origin, method, encoding and header surprises before engine dispatch', async t => {
  const f = await fixture(t);
  const before = [
    { Origin: 'null' }, { Origin: undefined }, { Origin: f.settings.origin + '/' }, { Origin: 'https://other.invalid' },
    { Host: 'localhost' }, { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'cross-site' },
    { 'X-Elevenex-Phone': undefined }, { 'X-Elevenex-Phone': '0' }, { Authorization: 'Bearer supplied' },
    { 'Content-Encoding': 'gzip' }, { 'Content-Type': 'text/plain' }, { 'X-Elevenex-Key': 'forged' },
    { 'X-Elevenex-Client-Token': 'forged' }, { 'X-Elevenex-Client-Scope': 'forged' },
  ];
  for (const headers of before) assert.ok((await f.pair(f.phone.code, 'Test', { headers })).status >= 400);
  assert.deepEqual(f.confirmations, []);
  await f.enroll();
  assert.equal((await f.ask('/phone/open', { json: {}, headers: { Cookie: f.device.cookie + '; ' + f.device.cookie } })).status, 401);
  assert.equal((await f.ask('/phone/open', { json: { machineId: 7 } })).status, 400);
  assert.equal((await f.ask('/phone/open?code=absent', { json: {} })).status, 403);
  assert.equal((await f.ask('/phone/open', { method: 'OPTIONS' })).status, 403);
  assert.equal((await f.ask('/phone/open', { method: 'POST', body: '[]' })).status, 400);
  assert.equal((await f.call('/api/info', { headers: { Origin: 'https://evil.invalid' } })).status, 403);
  assert.equal((await f.call('/api/info', { headers: { 'X-Elevenex-Phone': undefined } })).status, 403);
  assert.equal((await f.call('/api/info', { method: 'POST', json: {} })).status, 403);
  assert.equal((await f.call(workspace + '/tasks', { json: {}, headers: { 'Content-Length': 2 ** 21 + 1 } })).status, 413);
  for (const route of ['/api/desktop-client/sessions', '/api/client/v1/info', '/api/server', '/api/mcp', '/api/desktop-browser/tasks/4/jobs',
    '/api/desktop-browser/tasks/4/closed', '/api/desktop-browser/runtime/tasks/4/stream', '/api/code-workspaces/4/link-read',
    '/api/code-workspaces/4/upload-begin', task + '/terminals/2/service?port=8080', task + '/terminals/2/view',
    workspace + '/tasks?access_token=forged', workspace + '/tasks?cursor=a&cursor=b', task + '/git?scope=other',
    workspace + '/tasks?%63ursor=foo', workspace + '/tasks?cursor=%zz', workspace + '/leads?project=1&',
    workspace + '/terminal-owners/' + generation, task + '/../leads', task + '/%2e%2e/leads', task + '//git']) {
    assert.ok((await f.call(route)).status >= 400, route);
  }
  assert.deepEqual(f.calls, []);
});

test('a late open cannot dismiss a newer document and the open budget protects its session', async t => {
  const { promise: waiting, resolve: pause } = Promise.withResolvers();
  const f = await fixture(t, { waitForSession: pause });
  assert.equal((await f.pair(f.phone.code)).status, 204);
  const slow = f.ask('/phone/open', { json: {} });
  const request = await waiting;
  const closed = once(request, 'close', deadline());
  const next = await f.open();
  assert.equal((await slow).json.code, 'stale-scope');
  await closed;
  assert.equal(f.sessions[1].body.scopeId, next.scope.id);
  assert.equal((await f.call(workspace + '/tasks')).status, 200);
  for (let i = 0; i < 6; i++) await f.open();
  assert.equal((await f.ask('/phone/open', { json: {} })).status, 429);
  assert.equal(f.sessions.length, 8);
  assert.equal((await f.call(workspace + '/tasks')).status, 200);
});

test('each document rotates its token and resources, close is scoped and logout revokes the cookie', async t => {
  const f = await fixture(t);
  const first = await f.enroll(), old = f.route('/api/info');
  const previous = once(f.upstream, 'revoked', deadline());
  const second = await f.open();
  await previous;
  assert.notEqual(first.scope.id, second.scope.id);
  assert.equal(first.machineId, second.machineId);
  assert.equal(f.revoked[0].headers['x-elevenex-client-token'], token);
  for (const result of [await f.ask(old), await f.ask('/phone/' + first.scope.id + '/close', { json: {} })]) {
    assert.equal(result.status, 409);
    assert.equal(result.json.code, 'stale-scope');
  }
  assert.equal((await f.call(workspace + '/projects')).status, 200);
  assert.equal((await f.call('/close', { json: {} })).status, 204);
  assert.equal((await f.call(workspace + '/projects')).status, 409);
  await f.open();
  const other = handset(f);
  assert.equal((await other.ask(f.route('/api/info'))).status, 401);
  const logout = await f.ask('/phone/logout', { json: {} });
  assert.equal(logout.status, 204);
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  assert.equal((await f.ask('/phone/open', { json: {} })).status, 401);
  assert.equal((await f.call('/api/info')).status, 401);
  assert.equal(f.phone.ended.aborted, true);
});

test('remote token traffic stays separate from the tunnel and native key, even for compressed replies and errors', async t => {
  const f = await fixture(t, { remote: true, answer(call, res) {
    if (call.url.endsWith('/projects')) return res.writeHead(200, {
      'set-cookie': 'leak=1', 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-elevenex-key': engineKey,
    }).end(gzipSync('{"items":[]}'));
    if (call.url.endsWith('/leads')) return json(res, { code: 'stale-plan', message: 'Please reload.', extra: engineKey }, 409, { 'set-cookie': 'bad=1' });
    if (call.url.endsWith('/sessions')) return res.writeHead(307, { location: '/api/info' }).end();
    if (call.url.endsWith('/tasks')) return res.destroy();
    if (call.url.endsWith('/info')) return json(res, { machineId: 'private', backendSha: version, token });
    return json(res, { code: 'bad-token', message: 'Expired.' }, 401);
  } });
  const result = await f.enroll();
  assert.equal(result.scope.environment.hostId, result.machineId);
  assert.equal(f.sessions[0].headers.authorization, 'Bearer tunnel');
  const projects = await f.call(workspace + '/projects', { headers: { 'X-Forwarded-Host': 'other.invalid', 'x-extra': 'value' } });
  assert.equal(projects.status, 200);
  assert.deepEqual(projects.json, { items: [] });
  assert.equal(projects.headers['set-cookie'], undefined);
  assert.equal(projects.headers['x-elevenex-key'], undefined);
  const first = f.calls[0];
  assert.equal(first.url, '/api/client/v1/desktop-workspace/projects');
  for (const header of ['cookie', 'x-extra', 'x-forwarded-host', 'x-elevenex-key', 'x-elevenex-phone']) assert.equal(first.headers[header], undefined);
  assert.equal(first.headers['x-elevenex-client-token'], token);
  assert.equal(first.headers['x-elevenex-client-scope'], result.scope.id);
  assert.equal(first.headers.authorization, 'Bearer tunnel');
  assert.equal(first.headers.origin, APP_ORIGIN);
  assert.equal(first.headers['accept-encoding'], 'gzip');
  assert.deepEqual((await f.call('/api/info')).json, { machineId: result.machineId, backendSha: version });
  const refused = await f.call(workspace + '/leads', { json: { task: 3 } });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, { code: 'stale-plan', message: 'Please reload.' });
  assert.equal(refused.headers['set-cookie'], undefined);
  assert.equal((await f.call(workspace + '/sessions', { json: {} })).status, 503);
  assert.equal((await f.call(workspace + '/tasks', { json: { name: 'one' } })).status, 503);
  assert.equal(f.calls.length, 5, 'no redirect or replay');
  const denied = await f.call(task + '/git');
  assert.equal(denied.status, 409);
  assert.equal(denied.json.code, 'stale-scope');
  assert.equal((await f.call('/api/info')).status, 409);
});

test('workspace and chat streams keep event IDs, flush a first frame, and stop with the handset or the scope', async t => {
  const f = await fixture(t, { answer(_call, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('id: 4\nevent: change\ndata: {"projects":true}\n\n');
    res.once('close', () => f.upstream.emit('stream-ended'));
  } });
  await f.enroll();
  for (const path of [workspace + '/events?task=4', task + '/sessions/7/chat/events']) {
    const source = await f.send(f.route(path), { headers: { Accept: 'text/event-stream', 'Last-Event-ID': 'cursor:3' } });
    assert.equal(source.statusCode, 200);
    assert.equal(source.headers['x-accel-buffering'], 'no');
    assert.match((await once(source, 'data', deadline()))[0].toString(), /event: change/);
    const call = f.calls.at(-1);
    assert.equal(call.headers['last-event-id'], 'cursor:3');
    assert.equal(call.headers['x-elevenex-key'], undefined);
    const ended = once(f.upstream, 'stream-ended', deadline());
    source.on('error', () => undefined);
    if (path.includes('chat')) await f.open();
    else source.destroy();
    await ended;
  }
  assert.equal((await f.call(workspace + '/events')).status, 400);
  assert.equal((await f.call(workspace + '/events', { headers: { Accept: 'text/event-stream', 'Last-Event-ID': 'x'.repeat(129) } })).status, 400);
  assert.equal(f.calls.length, 2);
});

test('a compressed oversized event is cut off, and viewers and SSE share one document budget', async t => {
  const f = await fixture(t, { remote: true, answer(call, res) {
    if (call.url.endsWith('/events?task=4')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
      return res.end(gzipSync('data: ' + 'x'.repeat(2 * 1024 * 1024) + '\n\n'));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: first\n\n');
  } });
  await f.enroll();
  const headers = { Accept: 'text/event-stream' };
  await assert.rejects(f.call(workspace + '/events?task=4', { headers }), { code: 'ECONNRESET' });
  const read = () => f.send(f.route(workspace + '/events'), { headers });
  const streams = await Promise.all(Array.from({ length: 8 }, read));
  const closed = streams.map(stream => {
    assert.equal(stream.statusCode, 200);
    stream.on('error', () => undefined);
    stream.resume();
    return new Promise(resolve => stream.once('close', resolve));
  });
  assert.equal(await refusedSocket(f.socket(browser + '/stream')), 429);
  assert.equal((await f.call(workspace + '/events', { headers })).status, 429);
  assert.equal(f.calls.length, 9);
  await f.open();
  await Promise.all(closed);
  const fresh = await read();
  assert.equal(fresh.statusCode, 200);
  fresh.destroy();
});

test('a late reply cannot escape its document or machine, and a stopped host no longer listens', async t => {
  const f = await fixture(t, { answer(_call, res) {
    res.on('close', () => f.upstream.emit('aborted'));
    f.upstream.emit('waiting');
  } });
  await f.enroll();
  const waiting = once(f.upstream, 'waiting', deadline());
  const aborted = once(f.upstream, 'aborted', deadline());
  const pending = f.call(workspace + '/tasks', { json: { requestId: randomUUID() } });
  await waiting;
  await f.open();
  assert.equal((await pending).json.code, 'stale-scope');
  await aborted;
  assert.equal(f.calls.length, 1);
  const changed = once(f.phone.ended, 'abort', deadline());
  f.target.identity = 'new engine at same port';
  f.client.refresh(31);
  await changed;
  await f.phone.stop();
  await assert.rejects(f.ask('/'));
  assert.equal(f.sessions.length, 2);
});

test('only a matching finish receipt retires the desktop browser, including a bounded group of tasks', async t => {
  const f = await fixture(t, { answer: (call, res) => json(res, call.url.endsWith('/finish') ?
    { id: 4, state: 'finished' } : { task: 4, closedTasks: call.body.command.children.includes(6) ? [4, 6] : [4, 100] }) });
  await f.enroll();
  assert.equal((await f.call(task + '/finish', { json: { confirmStop: true } })).status, 200);
  assert.deepEqual(f.finished, [4]);
  const close = children => f.call(workspace + '/leads', { json: { task: 4, command: { action: 'close', children } } });
  assert.equal((await close([6])).status, 200);
  assert.equal((await close([5])).status, 503);
  assert.deepEqual(f.finished, [4, 4, 6]);
});

test('native routes have exact methods, IDs, queries and JSON keys, never an arbitrary endpoint', async t => {
  const f = await fixture(t);
  await f.enroll();
  const code = '/api/code-workspaces/4', identity = 'd'.repeat(64), app = task + '/apps/' + generation;
  for (const [path, body] of [
    [code + '/write', { identity, path: '/x', content: 'dGVzdA==' }],
    [code + '/write', { identity, path: '/x', content: '*', revision: null }],
    [code + '/write', { identity, path: '/x', content: '', revision: 'x' }],
    [code + '/read', { path: '/file' }], [code + '/read', { identity, path: '/../secret' }],
    [code + '/stat', { identity, path: '/.gIt/config' }], [code + '/directory', { identity, path: '/x\\y' }],
    [code + '/rename', { identity, path: '/old', target: '/d/../secret' }],
    [code + '/search', { identity, query: 'x', folder: '/..' }], [code + '/search-page', { identity, id: 'secret' }],
    [code + '/search', { identity, query: 'x', limit: 50000 }], [code + '/link-resolve', { identity, path: '/secret' }],
    [code + '/read', { identity, path: '/x', grant: 'outside' }], [code + '/transfer-read', { identity }],
    [code + '/upload-commit', { identity }], [code + '/changes', { identity, after: -1 }],
    [terminal, { owner: generation }], [terminal, { profile: { executable: 'run' } }], [terminal, { size: { rows: 0, cols: 2 } }],
    [terminal + '/2', { generation, type: 'interrupt', taskId: 7 }], [terminal + '/2', { type: 'interrupt' }],
    [terminal + '/2', { type: 'share', generation, typing: false, sessionId: 0 }],
    [terminal + '/2', { generation, type: 'other' }], [terminal + '/2', { generation, type: 'decide', allow: 1 }],
    [app + '/view', {}], [app, { type: 'start' }], [app, { type: 'stop', id: generation }],
    [task + '/artefacts', { id: 'upload' }], [browser + '/initial', {}],
  ]) assert.ok([400, 403].includes((await f.call(path, { json: body })).status), path);
  for (const path of [
    code + '?other=yes', code + '/read', '/api/code-workspaces/04', '/api/code-workspaces/0',
    task + '/apps?foo=9', app + '/output?after=-1', app + '/output?after=0&after=1',
    task + '/artefacts/a?revision=0', task + '/artefacts/unsafe_/versions?after=1&after=2',
    terminal + '/-1/context', terminal + '/2/context?generation=' + generation + '&port=3',
    browser + '/initial?allow=true', '/api/desktop-browser/runtime/tasks/9007199254740992/initial',
  ]) assert.ok([400, 403].includes((await f.call(path)).status), path);
  assert.equal((await f.call(terminal, { method: 'DELETE' })).status, 403);
  assert.equal(f.calls.length, 0);
});

test('a full native response budget refuses another large read before dispatch and recovers after drain', async t => {
  const { promise: full, resolve: filled } = Promise.withResolvers();
  const identity = 'd'.repeat(64), holding = [], value = { revision: 'e'.repeat(64), content: 'YWJj' };
  const f = await fixture(t, { answer(_call, res) {
    if (holding.length >= 4) return json(res, value);
    if (holding.push(res) === 4) filled();
  } });
  await f.enroll();
  const read = () => f.call('/api/code-workspaces/4/read', { json: { identity, path: '/test' } });
  const pending = Array.from({ length: 4 }, read);
  await full;
  assert.equal((await read()).status, 429);
  assert.equal(f.calls.length, 4);
  for (const reply of holding) json(reply, value);
  for (const result of await Promise.all(pending)) assert.deepEqual(result.json, value);
  assert.deepEqual((await read()).json, value);
});

test('native resource replies are validated, projected and confined to the requested task', async t => {
  const identity = 'd'.repeat(64), revision = 'e'.repeat(64), code = '/api/code-workspaces/4';
  const page = { taskId: 4, id: 'plan', revision: 1, title: 'Plan', folder: [], entry: true, format: 'text',
    bytes: 5, publishedAt: new Date().toISOString(), parts: [], sessionId: null };
  const app = { id: generation, taskId: 4, sessionId: null, name: 'Viewer', command: ['viewer'], folder: null, state: 'running',
    exitCode: null, window: true, createdAt: new Date().toISOString(), endedAt: null, private: true };
  const f = await fixture(t, { answer(call, res) {
    switch (call.url) {
      case code: return json(res, { taskId: 4, identity, storageIdentity: revision, branch: 'main', name: 'Test', grant: 'absent' });
      case code + '/read': return json(res, { revision, content: 'YWJj', debug: true });
      case code + '/directory': return json(res, { entries: [{ type: 1, name: '../file' }], next: null });
      case task + '/artefacts': return json(res, { taskId: 4, items: [page], next: null });
      case task + '/artefacts/plan?revision=1': return json(res, { artefact: page, content: 'Hello', private: engineKey });
      case task + '/artefacts/plan/versions?after=3': return json(res, { taskId: 5, items: [page], next: null });
      case task + '/apps': return json(res, { apps: [app], debug: true });
      case task + '/apps/' + generation + '/output?after=0': return json(res, { text: 'one', more: false, gap: false, next: 3, sensitive: true });
      case task + '/apps/' + generation: return json(res, { ...app, taskId: 8 });
      case terminal: return json(res, { terminals: [{ ...row, taskId: 1 }], scripts: [], limit: 8 });
      case browser + '/initial': return json(res, { ...state, scopeId: 'private', secret: true });
      default: return json(res, { taskId: 7, ...state, privacy: 'no' });
    }
  } });
  await f.enroll();
  assert.equal((await f.call(code)).json.grant, undefined);
  const read = await f.call(code + '/read', { json: { identity, path: '/a.txt' } });
  assert.deepEqual(read.json, { revision, content: 'YWJj' });
  assert.equal((await f.call(code + '/directory', { json: { identity, path: '/' } })).status, 503);
  assert.deepEqual((await f.call(task + '/artefacts')).json.items, [page]);
  assert.deepEqual((await f.call(task + '/artefacts/plan?revision=1')).json, { artefact: page, content: 'Hello' });
  assert.equal((await f.call(task + '/artefacts/plan/versions?after=3')).status, 503);
  assert.equal((await f.call(task + '/apps')).json.apps[0].private, undefined);
  assert.deepEqual((await f.call(task + '/apps/' + generation + '/output?after=0')).json, { text: 'one', more: false, gap: false, next: 3 });
  assert.equal((await f.call(task + '/apps/' + generation, { json: { type: 'again' } })).status, 503);
  assert.equal((await f.call(terminal)).status, 503);
  const initial = await f.call(browser + '/initial');
  assert.equal(initial.json.scopeId, f.device.scope);
  assert.equal(initial.json.secret, undefined);
  assert.equal((await f.call('/api/desktop-browser/runtime/tasks/7/initial')).status, 503);
  for (const { headers } of f.calls) {
    assert.equal(headers['x-elevenex-key'], engineKey);
    for (const field of ['cookie', 'origin', 'x-elevenex-client-token', 'x-elevenex-phone']) assert.equal(headers[field], undefined);
  }
});

test('a host-owned terminal survives a document reload and is cleaned up against its original engine', async t => {
  const f = await fixture(t, { answer: (_call, res) => json(res, { ...row, owner: 'hidden' }) });
  await f.enroll();
  const first = await f.call(terminal, { json: { size: { rows: 18, cols: 70 }, integration: false } });
  assert.equal(first.status, 200);
  assert.equal(first.json.owner, undefined);
  const { owner } = f.calls[0].body;
  assert.match(owner, /^[a-f0-9-]{36}$/);
  assert.notEqual(owner, f.device.scope);
  await f.open();
  await f.call(terminal, { json: {} });
  assert.equal(f.calls[1].body.owner, owner);
  const ended = once(f.upstream, 'terminals-ended', deadline());
  f.client.reset(31);
  await ended;
  await f.phone.stop();
  assert.equal(f.calls[2].url, workspace + '/terminal-owners/' + owner);
  assert.equal(f.calls[2].method, 'DELETE');
  assert.equal(f.calls.length, 3);
});

test('phone cleanup can finish on the last remote lease without disconnecting a newly arrived window', async t => {
  const ready = Promise.withResolvers(), cleaning = Promise.withResolvers(), ended = Promise.withResolvers();
  let stopped = 0, calls = 0;
  const connection = new RemoteConnection({
    host: { id: 'test', name: 'Test', host: loopback }, healthInterval: 60_000,
    changed() { if (connection.backendAccess()) ready.resolve(); },
    connect: async () => ({
      version, background: false, exited: new Promise(() => {}),
      engine: async () => ({ port: 4321, headers: {}, close: async () => {} }),
      close: async () => { stopped++; },
    }),
  });
  t.after(() => connection.dispose());
  connection.acquire(1, false);
  connection.acquire(2, false);
  await ready.promise;
  const detach = connection.onDisconnect(() => { calls++; cleaning.resolve(); return ended.promise; });
  await connection.release(1);
  assert.equal(calls, 0);
  const last = connection.release(2);
  await cleaning.promise;
  assert.equal(stopped, 0);
  connection.acquire(3, false);
  ended.resolve();
  await last;
  assert.equal(stopped, 0);
  assert.equal(connection.backendAccess().version, version);
  detach();
  await connection.release(3);
  assert.equal(stopped, 1);
  assert.equal(calls, 1);
});

async function connect(f, path) {
  const opening = once(f.wss, 'connection', deadline());
  const ws = f.socket(path);
  ws.on('error', () => undefined);
  const [[peer, request]] = await Promise.all([opening, once(ws, 'open', deadline())]);
  assert.equal(request.headers.cookie, undefined);
  assert.equal(request.headers.origin, undefined);
  assert.equal(request.headers['x-elevenex-key'], engineKey);
  return { ws, peer, request };
}

test('WebSocket upgrades have an independent cookie, origin, exact viewer and document gate', async t => {
  const f = await fixture(t);
  await f.enroll();
  const valid = terminal + '/2/view?after=0&generation=' + generation;
  for (const [path, opts] of [
    [valid, { origin: 'https://other.invalid' }], [valid, { origin: undefined }], [valid, { headers: {} }],
    [valid, { headers: { Cookie: f.device.cookie, 'X-Elevenex-Key': 'override' } }],
    [valid + '&after=4'], [terminal + '/2/view?after=-1'], [terminal + '/02/view'], [terminal + '/2/view?token=test'],
    [browser + '/stream?extra=yes'], [browser + '/initial'], ['/api/desktop-browser/tasks/4/jobs'],
    ['/api/mcp'], ['/api/code-workspaces/4/read'], [task + '/apps/test/view'], [task + '/apps/' + generation + '/view?x=1'],
  ]) assert.ok([400, 401, 403].includes(await refusedSocket(f.socket(path, opts))), path);
  const previous = f.device.scope;
  await f.open();
  f.device.scope = previous;
  assert.equal(await refusedSocket(f.socket(valid)), 409);
  assert.equal(f.sockets.length, 0);
});

test('a normal handset close reaches the engine as a normal close and releases the viewer', async t => {
  const f = await fixture(t);
  await f.enroll();
  for (let i = 0; i < 10; i++) {
    const { ws, peer } = await connect(f, browser + '/stream');
    const done = once(peer, 'close', deadline());
    ws.close(1000);
    assert.equal((await done)[0], 1000);
  }
});

function frame(header, bytes = Buffer.alloc(0)) {
  const data = Buffer.from(JSON.stringify(header)), length = Buffer.alloc(4);
  length.writeUInt32LE(data.length);
  return Buffer.concat([length, data, bytes]);
}

test('terminal ordering and acknowledgements survive a slow socket and the final closed frame gets through', async t => {
  const f = await fixture(t);
  await f.enroll();
  const { ws, peer, request } = await connect(f, terminal + '/2/view?generation=' + generation + '&after=0');
  assert.equal(request.url, terminal + '/2/view?after=0&generation=' + generation);
  const sent = once(peer, 'message', deadline());
  ws.send('{"type":"input","sequence":1,"data":"x"}');
  const [message, binary] = await sent;
  assert.equal(binary, false);
  assert.equal(JSON.parse(message).data, 'x');
  const displayed = once(ws, 'message', deadline());
  peer.send(frame({ type: 'row', row: { ...row, owner: 'hidden' }, key: 'hidden' }));
  const [clean] = await displayed;
  assert.ok(!clean.includes('hidden'));
  assert.equal(JSON.parse(clean.toString('utf8', 4)).row.taskId, 4);
  const received = [];
  ws.on('message', (bytes, binary) => {
    assert.equal(binary, true);
    const header = JSON.parse(bytes.toString('utf8', 4, 4 + bytes.readUInt32LE()));
    received.push(header.type === 'output' ? header.at : header.type);
  });
  const done = once(ws, 'close', deadline());
  ws.pause();
  for (let i = 0; i < 80; i++) peer.send(frame({ type: 'output', at: i * 65536, commands: [], size: { rows: 15, cols: 72 } }, Buffer.alloc(65536, i)));
  peer.send(frame({ type: 'closed' }));
  peer.close(1000);
  await delay(50);
  ws.resume();
  assert.equal((await done)[0], 1000);
  assert.deepEqual(received, [...Array.from({ length: 80 }, (_, i) => i * 65536), 'closed']);
});

test('app frames, user input, browser state and legitimate viewer takeover retain their wire meaning', async t => {
  const f = await fixture(t);
  await f.enroll();
  const app = await connect(f, task + '/apps/' + generation + '/view');
  const image = Buffer.alloc(20);
  image.writeUInt16BE(640, 8); image.writeUInt16BE(480, 10); image[12] = 1;
  const picture = once(app.ws, 'message', deadline());
  app.peer.send(image);
  assert.deepEqual(await picture, [image, true]);
  const input = once(app.peer, 'message', deadline());
  app.ws.send('{"seen":1}');
  assert.deepEqual(JSON.parse((await input)[0]), { seen: 1 });
  app.ws.close();
  const page = await connect(f, browser + '/stream');
  const ready = once(page.ws, 'message', deadline());
  page.peer.send(JSON.stringify({ event: 'state', state: { ...state, secret: 'gone' } }));
  const shown = JSON.parse((await ready)[0]);
  assert.equal(shown.state.secret, undefined);
  assert.equal(shown.state.scopeId, f.device.scope);
  const request = once(page.peer, 'message', deadline());
  page.ws.send(JSON.stringify({ id: 1, method: 'frame', body: { tabId: generation, after: 0 } }));
  assert.equal(JSON.parse((await request)[0]).method, 'frame');
  const meta = Buffer.from(JSON.stringify({ id: 1, width: 640, height: 480, sequence: 1, displayEpoch: 1 }));
  const jpeg = Buffer.concat([Buffer.alloc(4), meta, Buffer.from('picture')]);
  jpeg.writeUInt32BE(meta.length);
  const delivered = once(page.ws, 'message', deadline());
  page.peer.send(jpeg);
  assert.deepEqual(await delivered, [jpeg, true]);
  const gone = once(page.ws, 'close', deadline());
  page.peer.close(4001, 'taken');
  const [code, reason] = await gone;
  assert.equal(code, 4001);
  assert.equal(reason.toString(), 'taken');
});

test('a replaced or ended browser video cannot deliver late frames or end its replacement', async t => {
  const f = await fixture(t);
  await f.enroll();
  const { ws, peer } = await connect(f, browser + '/stream');
  const old = randomUUID(), active = randomUUID();
  const start = async (id, subscription) => {
    const sent = once(peer, 'message', deadline());
    ws.send(JSON.stringify({ id, method: 'video', body: { tabId: generation, subscription, action: 'start', sequence: 0, oneWay: true } }));
    assert.equal(JSON.parse((await sent)[0]).body.subscription, subscription);
  };
  const video = (subscription, tabId = generation) => {
    const header = Buffer.from(JSON.stringify({ event: 'video', subscription, tabId, sequence: 1, width: 640, height: 480,
      video: { epoch: randomUUID(), timestamp: 0, codec: 'avc1.42E02A', key: true } }));
    const packet = Buffer.concat([Buffer.alloc(4), header, Buffer.from('video')]);
    packet.writeUInt32BE(header.length);
    return packet;
  };
  const ended = subscription => JSON.stringify({ event: 'video-ended', subscription });
  await start(1, old);
  await start(2, active);
  const seen = [], frame = video(active);
  ws.on('message', (message, binary) => seen.push(binary ? message : message.toString()));
  const done = once(ws, 'close', deadline());
  peer.send(video(old));
  peer.send(ended(old));
  peer.send(video(active, randomUUID()));
  peer.send(frame);
  peer.send(ended(active));
  peer.send(video(active));
  peer.close();
  assert.equal((await done)[0], 1005);
  assert.deepEqual(seen, [frame, ended(active)]);
});

test('no viewer can invoke a native broker, overwrite a resource or survive a stale scope', async t => {
  const f = await fixture(t);
  await f.enroll();
  for (const [path, message] of [
    [browser + '/stream', { id: 1, method: 'webauthn' }],
    [browser + '/stream', { id: 1, method: 'transfer', body: { tabId: generation } }],
    [browser + '/stream', { id: 1, method: 'command', body: { kind: 'open', url: 'file:///local' } }],
    [browser + '/stream', { id: 1, method: 'command', body: { kind: 'outside', tabId: generation } }],
    [task + '/apps/' + generation + '/view', { scene: 1, input: { kind: 'run', argv: ['denied'] } }],
    [terminal + '/2/view', { type: 'input', sequence: 1, data: 'x', owner: generation }],
    [terminal + '/2/view', { type: 'input', sequence: 1, data: 'x'.repeat(65537) }],
  ]) {
    const { ws, peer } = await connect(f, path);
    let received = false;
    peer.on('message', () => { received = true; });
    const done = once(ws, 'close', deadline());
    ws.send(JSON.stringify(message));
    assert.equal((await done)[0], 1008);
    assert.equal(received, false);
  }
  const { ws, peer } = await connect(f, terminal + '/2/view');
  const ended = Promise.all([once(ws, 'close', deadline()), once(peer, 'close', deadline())]);
  await f.open();
  await ended;
  assert.equal(f.phone.ended.aborted, false);
});

test('wall-clock expiry applies after sleep, including a confirmation returned too late', async t => {
  const invite = await fixture(t);
  const pending = await fixture(t, { confirm: async () => { now += 100_000; return true; } });
  const active = await fixture(t);
  await active.enroll();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const code = pending.phone.code;
  assert.equal((await pending.pair(code)).status, 401);
  assert.equal(pending.device.cookie, '');
  now += 30_000;
  assert.equal((await invite.pair(invite.phone.code)).status, 401);
  assert.equal(invite.confirmations.length, 0);
  now += 2 * 60 * 60_000;
  const stale = await active.call('/api/info');
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'stale-scope');
  now += 6 * 60 * 60_000;
  assert.equal((await active.ask('/phone/open', { json: {} })).status, 401);
  assert.ok(active.phone.ended.aborted);
});

test('connection loss during native confirmation cannot grant the next selected machine', async t => {
  let answer;
  const decision = new Promise(resolve => { answer = resolve; });
  let seen;
  const prompt = new Promise(resolve => { seen = resolve; });
  const f = await fixture(t, { confirm(_name, signal) { seen(signal); return decision; } });
  const code = f.phone.code;
  const result = f.pair(code).catch(() => undefined);
  const signal = await prompt;
  f.client.detach(31);
  assert.equal(signal.aborted, true);
  answer(true);
  assert.notEqual((await result)?.status, 204);
  assert.equal(f.device.cookie, '');
  assert.equal(f.sessions.length, 0);
});

test('a private TLS proxy preserves the exact public authority, browser cookie, SSE and WSS on a loopback-only upstream', async t => {
  const tls = require('node:tls');
  const setup = await profile(t);
  const { cert, key, port } = setup.settings;
  const sockets = new Set();
  const proxy = tls.createServer({ cert, key }, incoming => {
    const upstream = tls.connect({ host: loopback, port, ca: cert });
    for (const socket of [incoming, upstream]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => { sockets.delete(socket); incoming.destroy(); upstream.destroy(); });
    }
    incoming.pipe(upstream).pipe(incoming);
  });
  proxy.listen(0, loopback);
  await once(proxy, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    proxy.close();
  });
  const publicPort = proxy.address().port;
  const origin = 'https://' + loopback + ':' + publicPort;
  await writeFile(setup.file, JSON.stringify({ ...setup.address, origin, port }));
  setup.settings = await readPhoneSettings(setup.file);
  const f = await fixture(t, { setup, answer(call, res) {
    if (call.url.endsWith('/events')) return res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: hello\n\n');
    return json(res, { items: [] });
  } });
  const device = handset({ settings: { ...setup.settings, port: publicPort } });
  assert.equal((await device.ask('/')).status, 200);
  assert.equal((await f.ask('/', { headers: { Host: loopback + ':' + port, 'X-Forwarded-Host': new URL(origin).host } })).status, 403);
  assert.equal((await device.pair(f.phone.code)).status, 204);
  await device.open();
  assert.equal((await device.call(workspace + '/tasks')).status, 200);
  assert.equal((await device.call(workspace + '/events', { headers: { Accept: 'text/event-stream' } })).body, 'data: hello\n\n');
  const meeting = once(f.wss, 'connection', deadline());
  const ws = device.socket(browser + '/stream');
  const [peer] = await meeting;
  const shown = once(ws, 'message', deadline());
  peer.send(JSON.stringify({ event: 'state', state }));
  assert.equal(JSON.parse((await shown)[0]).state.taskId, 4);
  const gone = once(ws, 'close', deadline());
  peer.close(4001, 'taken');
  assert.equal((await gone)[0], 4001);
});
