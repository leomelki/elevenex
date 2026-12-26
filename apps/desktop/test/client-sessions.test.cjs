const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { setImmediate } = require('node:timers/promises');
const { BackendClient } = require('../dist/backend-client/client');
const { DesktopClientSessions } = require('../dist/backend-client/client-sessions');

const version = 'a'.repeat(40);
const supported = { backendSha: version, clientSessions: 1 };
const path = '/api/desktop-client/sessions';
const workspace = { role: 'workspace' };
const review = { role: 'review', taskId: 7 };
const session = (digit = '1') => ({ version: 1, token: digit.repeat(64), expiresAt: Date.now() + 900_000 });
const json = (body, status = 200) => globalThis.Response.json(body, { status });
const revoked = () => new globalThis.Response(null, { status: 204 });

function setup(t, url = 'http://127.0.0.1:12345') {
  const target = { url, version, identity: url, environment: { kind: 'local' },
    headers: { 'X-Elevenex-Code-Access': 'c'.repeat(64) } };
  const client = new BackendClient(() => target, () => {});
  client.attach(1);
  const scope = client.state(1).scope.id;
  const binding = { role: workspace };
  const sessions = new DesktopClientSessions(client, () => binding.role);
  t.after(() => { sessions.dispose(); client.dispose(); });
  return { client, sessions, target, binding, scope, resolve: () => sessions.resolve(1, scope) };
}

test('one authenticated probe and review session per window, revoked on document reset', { timeout: 5000 }, async t => {
  const issued = session();
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method, req.url, body && JSON.parse(body)]);
    assert.equal(req.headers['x-elevenex-code-access'], 'c'.repeat(64));
    assert.equal(req.headers.origin, undefined);
    assert.equal(req.headers['sec-fetch-site'], undefined);
    if (req.method === 'DELETE') {
      assert.equal(req.headers['x-elevenex-client-token'], issued.token);
      res.writeHead(204).end();
      server.emit('revoked');
    } else {
      res.writeHead(req.method === 'GET' ? 200 : 201, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.method === 'GET' ? supported : issued));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { client, scope, binding, resolve } = setup(t, 'http://127.0.0.1:' + server.address().port);
  binding.role = review;
  assert.deepEqual(await Promise.all([resolve(), resolve()]), [issued, issued]);
  assert.deepEqual(await resolve(), issued);
  const deleted = once(server, 'revoked');
  client.reset(1);
  await deleted;
  await assert.rejects(resolve());
  assert.deepEqual(requests, [
    ['GET', '/api/info', ''],
    ['POST', path, { version: 1, scopeId: scope, ...review }],
    ['DELETE', path, ''],
  ]);
});

test('only a matching legacy info response permits fallback, with one decision per scope', async t => {
  const { client, sessions } = setup(t);
  const replies = [
    json({ backendSha: version }),
    json({ backendSha: 'other' }), json({}), json({ ...supported, clientSessions: null }),
    json({ ...supported, clientSessions: 2 }), json({ backendSha: version }, 206),
    json({ backendSha: version }, 401), json({ backendSha: version }, 403),
    json({ backendSha: version, junk: 'x'.repeat(4096) }),
  ];
  const probe = t.mock.method(globalThis, 'fetch', async () => replies.shift());
  const count = replies.length;
  for (let i = 1; i <= count; i++) {
    client.reset(1);
    const resolve = () => sessions.resolve(1, client.state(1).scope.id);
    for (let j = 0; j < 2; j++) {
      if (i === 1) assert.equal(await resolve(), null);
      else await assert.rejects(resolve());
    }
    assert.equal(probe.mock.callCount(), i);
  }
});

test('failed or malformed grants never downgrade, even if a subsequent probe would be legacy', async t => {
  const { resolve } = setup(t);
  let probes = 0;
  const replies = [
    json(session(), 403), json(session(), 404), json({ ...session(), token: 'A'.repeat(64) }),
    json({ ...session(), version: 2 }), json({ ...session(), expiresAt: Date.now() - 1 }),
    json({ ...session(), expiresAt: Date.now() + 86400000 }),
  ];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (init.method === 'GET') return json(++probes === 1 ? supported : { backendSha: version });
    if (init.method === 'DELETE') return revoked();
    return replies.shift();
  });
  const count = replies.length;
  for (let i = 0; i < count; i++) await assert.rejects(resolve());
  assert.equal(replies.length, 0);
  assert.equal(probes, 1);
});

test('config changes revoke the old grant without a stale caller disturbing the new scope', async t => {
  let configuration = 'first';
  const client = new BackendClient(() => ({
    identity: 'same', configurationIdentity: configuration, environment: { kind: 'local' },
    url: 'http://127.0.0.1:12345', version, headers: {},
  }), () => {});
  const sessions = new DesktopClientSessions(client, () => workspace);
  t.after(() => client.dispose());
  let posts = 0;
  const deleted = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (init.method === 'GET') return json(supported);
    if (init.method === 'POST') return json(session(String(++posts)));
    deleted.push(init.headers['X-Elevenex-Client-Token']);
    return revoked();
  });
  client.attach(1);
  const first = client.state(1).scope.id;
  await sessions.resolve(1, first);
  configuration = 'second';
  const second = client.state(1).scope.id;
  assert.deepEqual(deleted, [session().token]);
  assert.equal((await sessions.resolve(1, second)).token, session('2').token);
  await assert.rejects(sessions.resolve(1, first));
  assert.equal((await sessions.resolve(1, second)).token, session('2').token);
  client.dispose();
  assert.deepEqual(deleted, [session().token, session('2').token]);
});

test('switching scopes aborts a pending probe and prevents stale issuance', async t => {
  const { client, resolve } = setup(t);
  const answer = Promise.withResolvers();
  const probe = t.mock.method(globalThis, 'fetch', () => answer.promise);
  const pending = resolve();
  client.detach(1);
  assert.ok(probe.mock.calls[0].arguments[1].signal.aborted);
  answer.resolve(json(supported));
  await assert.rejects(pending);
  assert.equal(probe.mock.callCount(), 1);
});

test('a late grant for an invalidated role or document is revoked on the original forward', async t => {
  const { client, sessions, binding, target } = setup(t);
  target.headers = { Authorization: 'Bearer private' };
  const deleted = [];
  let post;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'GET') return json(supported);
    if (init.method === 'POST') return post.promise;
    deleted.push([url.href, init.headers.Authorization, init.headers['X-Elevenex-Client-Token']]);
    return revoked();
  });
  for (const change of [() => { binding.role = review; }, () => client.reset(1)]) {
    post = Promise.withResolvers();
    const result = sessions.resolve(1, client.state(1).scope.id);
    await setImmediate();
    change();
    post.resolve(json(session()));
    await assert.rejects(result);
    assert.deepEqual(deleted.shift(), [target.url + path, 'Bearer private', session().token]);
  }
});

test('renewal overlaps active reads, uses the remote clock and cleans up both grants and timers', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { resolve, sessions } = setup(t);
  let posts = 0;
  const deleted = [];
  const next = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (init.method === 'GET') return json(supported);
    if (init.method === 'POST') {
      const current = session(String(++posts));
      const reply = json({ ...current, expiresAt: current.expiresAt + 3600000 });
      reply.headers.set('date', new Date(Date.now() + 3600000).toUTCString());
      if (posts === 2) await next.promise;
      return reply;
    }
    deleted.push(init.headers['X-Elevenex-Client-Token']);
    return revoked();
  });
  assert.equal((await resolve()).token, session().token);
  t.mock.timers.tick(660_000);
  assert.equal(posts, 2);
  assert.equal((await resolve()).token, session().token);
  t.mock.timers.tick(50_000);
  const lateCommit = resolve();
  await setImmediate();
  next.resolve();
  assert.equal((await lateCommit).token, session('2').token);
  await setImmediate();
  assert.equal((await resolve()).token, session('2').token);
  assert.deepEqual(deleted, []);
  sessions.dispose();
  sessions.dispose();
  assert.deepEqual(deleted.sort(), [session().token, session('2').token]);
  t.mock.timers.tick(900_000);
  assert.equal(posts, 2);
  await assert.rejects(resolve());
});

test('a later caller can retry a transient probe without replay or parallel discovery', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { resolve } = setup(t);
  let probes = 0;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (init.method === 'GET') return json(supported, ++probes === 1 ? 503 : 200);
    return init.method === 'DELETE' ? revoked() : json(session());
  });
  await assert.rejects(resolve());
  await assert.rejects(resolve());
  assert.equal(probes, 1);
  t.mock.timers.tick(2_001);
  const [a, b] = await Promise.all([resolve(), resolve()]);
  assert.equal(a.token, b.token);
  assert.equal(probes, 2);
});

test('verified remote capability skips the duplicate info round trip and never downgrades after denial', async t => {
  const { target, client, sessions } = setup(t);
  target.clientSessions = 1;
  target.environment = { kind: 'remote', hostId: 'host' };
  target.headers = { Authorization: 'Bearer fixture' };
  client.reset(1);
  const scope = client.state(1).scope.id;
  const methods = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    methods.push(init.method);
    return json({}, 403);
  });
  const a = sessions.resolve(1, scope);
  const b = sessions.resolve(1, scope);
  await Promise.all([assert.rejects(a), assert.rejects(b)]);
  assert.deepEqual(methods, ['POST']);
});

test('a rejected session cannot renew itself or accept a late grant in the same scope', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { sessions, scope, client, resolve } = setup(t);
  const renewal = Promise.withResolvers();
  let posts = 0;
  const revokedTokens = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (init.method === 'GET') return json(supported);
    if (init.method === 'DELETE') {
      revokedTokens.push(init.headers['X-Elevenex-Client-Token']);
      return revoked();
    }
    return ++posts === 2 ? renewal.promise : json(session(String(posts)));
  });
  const first = await resolve();
  t.mock.timers.tick(660_000);
  assert.equal(posts, 2);
  sessions.reject(1, scope, first);
  renewal.resolve(json(session('2')));
  await setImmediate();
  await assert.rejects(resolve());
  assert.equal(posts, 2);
  assert.deepEqual(revokedTokens, [first.token, session('2').token]);
  client.reset(1);
  const nextScope = client.state(1).scope.id;
  const next = await sessions.resolve(1, nextScope);
  sessions.reject(1, scope, first);
  assert.equal(await sessions.resolve(1, nextScope), next);
});
