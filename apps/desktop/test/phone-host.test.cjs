const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { chmod, link, mkdir, readFile, readdir, stat, symlink, writeFile } = fs;
const { createServer } = require('node:http');
const os = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { gzipSync } = require('node:zlib');
const { WebSocketServer } = require('ws');
const { certificate, handset, host, loopback, profile } = require('./phone-fixture.cjs');
const { readPhoneSettings } = require('../dist/phone/config');
const { PhoneSetup } = require('../dist/phone/setup');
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
      // Node's cached HTTP Date can outlive its second and make a valid grant look too long.
      const issuedAt = Date.now();
      res.setHeader('Date', new Date(issuedAt).toUTCString());
      return json(res, { token, expiresAt: issuedAt + 900_000 });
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

const site = 'desk.example.test';
const lan = '192.168.10.8';
const direct = { host: site, listen: lan, proxy: false, phonePort: '7443', upstreamPort: '7443' };
const proxy = { ...direct, listen: loopback, proxy: true, phonePort: '443' };

async function setupFiles(t, names = [site]) {
  const f = await profile(t, { names, addresses: [
    Buffer.from([192, 168, 10, 8]), Buffer.from([127, 0, 0, 1]), Buffer.from([198, 51, 100, 1]),
    Buffer.from('fd01000000000000000000000000000a', 'hex'),
  ] });
  const file = join(f.folder, 'first-use.json');
  const networks = {
    'Wi-Fi': [{ address: lan }, { address: lan }, { address: 'fe80::a' }, { address: '169.254.1.1' }],
    'VPN\u202e': [{ address: 'fd01:0:0:0:0:0:0:a' }, { address: 'fd01::a%2' }],
    Other: [{ address: '10.3.2.1', internal: true }, { address: '100.64.1.1' },
      { address: '0.0.0.0' }, { address: loopback }, { address: '::1' }, { address: '198.51.100.1' }],
  };
  t.mock.method(os, 'networkInterfaces', () => networks);
  const setup = new PhoneSetup(file);
  assert.deepEqual(await setup.load(), {});
  const selected = async () => {
    await setup.chooseCertificate(f.address.certificate);
    await setup.chooseKey(f.address.privateKey);
  };
  return { ...f, networks, setup, selected, file };
}

test('guided setup only offers exact certified names and local private interfaces, with no files in the view', async t => {
  const { setup, file, selected, address } = await setupFiles(t, [
    site.toUpperCase(), site, '*.example.test', 'localhost', 'dev.localhost', '127.1', '198.51.100.1',
    'other.example.test', 'bad.test, DNS:injected.test', 'path.test/foo', '-bad.test',
  ]);
  assert.equal(setup.view().keyReady, false);
  await assert.rejects(setup.chooseKey(address.privateKey), /chain first/);
  await selected();
  const view = setup.view();
  assert.deepEqual(view.names, [site, 'other.example.test', lan, 'fd01::a']);
  assert.deepEqual(view.interfaces, [{ address: lan, name: 'Wi-Fi' }, { address: 'fd01::a', name: 'VPN' }]);
  assert.ok(view.keyReady && view.expires > Date.now());
  assert.doesNotMatch(JSON.stringify(view), /pem|privateKey|BEGIN|Buffer|filePaths/i);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  await assert.rejects(setup.save(direct, () => false), /cancelled/);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const settings = await setup.save(direct, () => true);
  assert.equal(settings.origin, 'https://' + site + ':7443');
  assert.equal(settings.listen, lan);
  assert.equal(settings.port, 7443);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved, { ...address, origin: settings.origin, listen: lan, port: 7443 });
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readPhoneSettings(file), settings);
  const next = new PhoneSetup(file);
  assert.ok((await next.load()).settings);
  assert.deepEqual(next.view().saved, direct);
  assert.equal(next.view().keyReady, true);
  assert.doesNotMatch(JSON.stringify(next.view()), /pem|privateKey|BEGIN|Buffer|filePaths/i);
  const changed = await next.save({ ...direct, host: 'fd01::a', listen: 'fd01::a', phonePort: '443' }, () => true);
  assert.equal(changed.origin, 'https://[fd01::a]');
  assert.equal(changed.listen, 'fd01::a');
  assert.equal(changed.port, 443);
  assert.deepEqual(await readPhoneSettings(file), changed);
});

test('setup rejects forged choices, stale NICs and invalid direct binds without persisting or falling back', async t => {
  const { file, setup, selected, networks } = await setupFiles(t);
  await selected();
  for (const patch of [
    { host: 'other.example.test' }, { host: 'dev:443@' + site }, { host: 'https://' + site }, { host: '*' },
    { host: 'fd01::a' }, { host: lan, listen: 'fd01::a' }, { listen: '127.0.0.1' }, { listen: '::1' },
    { listen: '0.0.0.0' }, { listen: '::' }, { listen: '10.3.2.1' }, { listen: '192.168.10.9' },
    { listen: '198.51.100.1' }, { listen: site }, { proxy: true }, { proxy: 'false' }, { phonePort: 7443 },
    { phonePort: '0' }, { phonePort: '65536' }, { phonePort: '-1' }, { phonePort: '443\n' },
    { phonePort: '5e3' }, { phonePort: '0443' }, { ...proxy, upstreamPort: '0' },
    { certificate: 'elsewhere' }, { privateKey: 'elsewhere' }, { origin: 'https://example.test' },
  ]) await assert.rejects(setup.save({ ...direct, ...patch }, () => true));
  networks['Wi-Fi'] = [];
  networks.Other.push({ address: lan });
  // The same address moved to a different adapter after the sheet was shown.
  await assert.rejects(setup.save(direct, () => true), /unavailable/);
  networks.Other = [];
  await assert.rejects(setup.save(direct, () => true), /unavailable/);
  assert.deepEqual(setup.view().interfaces.map(item => item.address), ['fd01::a']);
  networks['Wi-Fi'] = [{ address: lan }];
  setup.refresh();
  assert.ok(setup.view().interfaces.some(item => item.address === lan));
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('a saved address on two adapters returns to setup and is checked again after the start prompt', async t => {
  const { setup, file, selected, networks } = await setupFiles(t);
  await selected();
  await setup.save(direct, () => true);
  networks.Other.push({ address: lan });
  const edit = new PhoneSetup(file);
  assert.match((await edit.load()).problem, /interface is unavailable/);
  assert.ok(!edit.view().interfaces.some(item => item.address === lan));
  assert.equal(edit.view().keyReady, true);
  networks.Other = [];
  edit.refresh();
  edit.verifyInterface(lan);
  networks['Wi-Fi'] = [];
  assert.throws(() => edit.verifyInterface(lan), /unavailable/);
});

test('an explicit private proxy can use an independent HTTPS port on loopback with no eligible LAN', async t => {
  const { file, setup, selected, networks } = await setupFiles(t);
  await selected();
  for (const nic of Object.keys(networks)) delete networks[nic];
  setup.refresh();
  assert.deepEqual(setup.view().interfaces, []);
  const value = await setup.save(proxy, () => true);
  assert.equal(value.origin, 'https://' + site);
  assert.equal(value.listen, loopback);
  assert.equal(value.port, 7443);
  const edit = new PhoneSetup(file);
  await edit.load();
  assert.deepEqual(edit.view().saved, proxy);
  const v6 = await edit.save({ ...proxy, listen: '::1', phonePort: '8443', upstreamPort: '9443' }, () => true);
  assert.equal(v6.origin, 'https://' + site + ':8443');
  assert.equal(v6.listen, '::1');
  assert.equal(v6.port, 9443);
});

test('chain and key errors disclose no file contents, and replaced files must pass validation again', async t => {
  const { setup, file, folder, address, selected } = await setupFiles(t);
  const bad = join(folder, 'invalid.pem');
  const denied = async (data, reason) => {
    await writeFile(bad, data, { mode: 0o600 });
    await assert.rejects(setup.chooseCertificate(bad), reason);
    assert.deepEqual(setup.view().names, []);
    assert.equal(setup.view().keyReady, false);
  };
  await denied('secret input', /PEM certificate chain/);
  await denied(certificate({ names: [site], until: '20210101000000Z' }).cert, /expired/);
  await denied(certificate({ names: ['*.example.test'] }).cert, /exact DNS/);
  await denied(certificate().cert, /localhost/);
  await denied(Buffer.alloc(128 * 1024 + 1), /128 KiB/);
  await assert.rejects(setup.chooseCertificate('../chain.pem'), /local file/);
  await assert.rejects(setup.chooseCertificate('\\\\invalid\\share\\chain.pem'), /local file/);
  await selected();
  await writeFile(bad, certificate().key);
  await assert.rejects(setup.chooseKey(bad), /match the certificate/);
  assert.equal(setup.view().keyReady, false);
  await assert.rejects(setup.save(proxy, () => true), /matching key/);
  await writeFile(bad, 'secret input');
  await assert.rejects(setup.chooseKey(bad), error => !/secret input|invalid\.pem|BEGIN/.test(error.message));
  if (process.platform !== 'win32') {
    await chmod(bad, 0o644);
    await assert.rejects(setup.chooseKey(bad), /0600/);
  }
  await selected();
  const firstKey = await readFile(address.privateKey);
  await writeFile(address.privateKey, certificate().key);
  await assert.rejects(setup.save(proxy, () => true), /match the certificate/);
  assert.equal(setup.view().keyReady, false);
  await writeFile(address.privateKey, firstKey);
  await selected();
  const renewed = certificate({ names: [site] });
  await writeFile(address.certificate, renewed.cert);
  await writeFile(address.privateKey, renewed.key);
  await assert.rejects(setup.save(proxy, () => true), /certificate changed/);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('setup preserves administrator changes, refuses checkout writes and leaves no partial settings', async t => {
  const { setup, file, folder, address, selected } = await setupFiles(t);
  await selected();
  const original = '{malformed ADMIN-ONLY';
  await writeFile(file, original);
  await assert.rejects(setup.save(proxy, () => true), /changed elsewhere/);
  const edit = new PhoneSetup(file);
  const { problem } = await edit.load();
  assert.match(problem, /invalid/);
  assert.doesNotMatch(problem, /ADMIN-ONLY/);
  assert.equal(edit.view().replacing, true);
  await edit.chooseCertificate(address.certificate);
  await edit.chooseKey(address.privateKey);
  await assert.rejects(edit.save(proxy, () => false), /cancelled/);
  assert.equal(await readFile(file, 'utf8'), original);
  const marker = join(folder, '.git');
  await mkdir(marker);
  await assert.rejects(edit.save(proxy, () => true), /outside a Git checkout/);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal((await readdir(folder)).filter(entry => entry.endsWith('.tmp')).length, 0);
});

test('a failed atomic replacement keeps the old settings intact and a retry is explicit', async t => {
  const { setup, file, folder, selected } = await setupFiles(t);
  await selected();
  await setup.save(proxy, () => true);
  const original = await readFile(file, 'utf8');
  const edit = new PhoneSetup(file);
  await edit.load();
  const attempts = [];
  const publish = t.mock.method(fs, 'rename', async (from, to) => {
    attempts.push({ to, current: await readFile(file, 'utf8'), proposedPort: (await readPhoneSettings(from)).port });
    throw new Error('test-only write failure with private data');
  });
  const change = { ...proxy, upstreamPort: '9443' };
  await assert.rejects(edit.save(change, () => true), error =>
    error.message.includes('write access') && !error.message.includes('private data'));
  assert.deepEqual(attempts, [{ to: file, current: original, proposedPort: 9443 }]);
  publish.mock.restore();
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal((await edit.save(change, () => true)).port, 9443);
  assert.equal((await readPhoneSettings(file)).port, 9443);
  assert.deepEqual((await readdir(folder)).filter(name => name.endsWith('.tmp')), []);
});

test('an empty profile file can be replaced explicitly, a linked administrator file cannot', async t => {
  const { address, file, folder } = await setupFiles(t);
  await writeFile(file, '');
  const setup = new PhoneSetup(file);
  assert.ok((await setup.load()).problem);
  assert.equal(setup.view().replacing, true);
  await setup.chooseCertificate(address.certificate);
  await setup.chooseKey(address.privateKey);
  await setup.save(proxy, () => true);
  await link(file, join(folder, 'managed.json'));
  const readOnly = new PhoneSetup(file);
  assert.ok((await readOnly.load()).settings);
  await assert.rejects(readOnly.save(direct, () => true), /linked settings file/);
  assert.equal((await readPhoneSettings(file)).listen, loopback);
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
  const unpaired = await f.ask('/phone/open', { json: {} });
  assert.equal(unpaired.status, 401);
  assert.equal(unpaired.json.code, 'unpaired');
  assert.match(unpaired.json.message, /Pair Web Browser/);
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

test('threads forwards only scoped reads with known views and unique search fields', async t => {
  const f = await fixture(t);
  const { scope } = await f.enroll();
  const threads = workspace + '/threads';
  for (const view of ['all', 'running', 'attention', 'unread', 'archived']) {
    const query = '?view=' + view + '&query=two%20words&limit=10&cursor=next';
    assert.equal((await f.call(threads + query)).status, 200);
    const call = f.calls.at(-1);
    assert.equal(call.method, 'GET');
    assert.equal(call.url, '/api/client/v1/desktop-workspace/threads' + query);
    assert.equal(call.headers['x-elevenex-client-scope'], scope.id);
  }
  for (const query of ['view=', 'view=unknown', 'view=all&view=unread', 'query=a&query=b', 'projectId=1']) {
    assert.equal((await f.call(threads + '?' + query)).status, 400, query);
  }
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    assert.equal((await f.call(threads, { method, json: method === 'DELETE' ? undefined : {} })).status, 403, method);
  }
  assert.equal(f.calls.length, 5);
});

test('open rejects and revokes a grant whose HTTP Date trails issuance by 1001 ms', async t => {
  const issuedAt = Date.parse('2026-01-01T00:00:01.001Z');
  const f = await fixture(t, { waitForSession(res) {
    res.setHeader('Date', new Date(issuedAt - 1001).toUTCString());
    return json(res, { token, expiresAt: issuedAt + 900_000 });
  } });
  assert.equal((await f.pair(f.phone.code)).status, 204);
  const revoked = once(f.upstream, 'revoked', deadline());
  assert.equal((await f.ask('/phone/open', { json: {} })).status, 503);
  await revoked;
  assert.equal(f.revoked[0].headers['x-elevenex-client-token'], token);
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

test('phone browser restricts chooser actions and receipts on the private stream', async t => {
  const f = await fixture(t);
  await f.enroll();
  const { ws, peer } = await connect(f, browser + '/stream');
  const ready = once(ws, 'message', deadline());
  peer.send(JSON.stringify({ event: 'state', state: { ...state, phoneChooser: 1 } }));
  assert.equal(JSON.parse((await ready)[0]).state.phoneChooser, 1);
  const target = { tabId: generation, generation: 1, requestId: generation, origin: 'http://localhost:3000' };
  let id = 0;
  for (const part of [{ kind: 'check' }, { kind: 'verify' }, { kind: 'upload-start', files: [{ name: 'hello.txt', size: 2 }] },
    { kind: 'upload-chunk', index: 0, offset: 0, data: 'b2s=' }, { kind: 'upload-finish' }]) {
    const body = { ...target, part, ...(id ? { token: generation } : {}) };
    const message = { id: ++id, method: 'chooser', body };
    const sent = once(peer, 'message', deadline());
    ws.send(JSON.stringify(message));
    assert.deepEqual(JSON.parse((await sent)[0]), message);
    const received = once(ws, 'message', deadline());
    const reply = { id, result: { kind: part.kind, token: generation } };
    peer.send(JSON.stringify(reply));
    assert.deepEqual(JSON.parse((await received)[0]), reply);
  }
  ws.close();
  const { BrowserViewer } = require('../dist/phone/browser');
  const viewer = new BrowserViewer('lease', 4);
  const send = extra => viewer.request({ id: 1, method: 'chooser', body: { ...target, token: generation,
    part: { kind: 'upload-finish' }, ...extra } });
  for (const extra of [{ origin: 'https://user@localhost' }, { origin: 'https://localhost/' }, { origin: 'null' },
    { selector: 'input' }, { generation: 0 }, { token: undefined }, { part: { kind: 'download-read', offset: 0 } },
    { part: { kind: 'upload-start', files: [{ name: '../a.txt', size: 1 }] } },
    { part: { kind: 'upload-start', files: [{ name: 'a', size: 33554432 }, { name: 'b', size: 1 }] } },
    { part: { kind: 'upload-chunk', index: 0, offset: 0, data: 'eB==' } }]) assert.throws(() => send(extra));
  send({});
  assert.throws(() => viewer.response(Buffer.from(JSON.stringify({ id: 1, result: {
    kind: 'upload-finish', token: generation, secret: 'private' } })), false));
});

test('phone browser withholds unsolicited element data on both reads and events', () => {
  const { browserState, BrowserViewer } = require('../dist/phone/browser');
  const picked = { tag: 'button', selector: 'css=[data-elevenex-picked="' + generation + '"]', x: 1, y: 1, width: 2, height: 2 };
  const raw = { ...state, picked, pickerMessage: 'private' };
  const viewer = new BrowserViewer('lease', 4);
  const update = JSON.parse(viewer.response(Buffer.from(JSON.stringify({ event: 'state', state: raw })), false));
  for (const result of [browserState(raw, 'lease', 4), update.state]) {
    assert.equal(result.picked, null);
    assert.equal(result.picking, true);
    assert.equal(result.pickerMessage, undefined);
    assert.equal(result.elementSnapshots, undefined);
  }
  for (const body of [{ kind: 'pick', enabled: true, visual: 1 }, { kind: 'agent-request-pick', requestId: generation }]) {
    assert.throws(() => viewer.request({ id: 1, method: 'command', body }));
  }
  viewer.request({ id: 1, method: 'command', body: { kind: 'pick', enabled: false } });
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
