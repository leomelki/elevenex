const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer, connect } = require('node:net');
const { Duplex } = require('node:stream');
const { ConnectAccount } = require('../dist/connect/account');
const { ConnectDesktop } = require('../dist/connect/desktop');
const { openDesktop, serveDesktop } = require('../dist/connect/transport');
const { bridge, ORDER } = require('./bridge-fixture.cjs');

const timeout = { timeout: 15000 };
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const text = async stream => { const parts = []; for await (const part of stream) parts.push(part); return Buffer.concat(parts).toString(); };

/** Two ends of an authenticated connection. */
function wires() {
  const ends = [0, 1].map(() => new Duplex({ read() {}, write(bytes, _encoding, done) { this.peer.push(bytes); done(); }, final(done) { this.peer.push(null); done(); },
    destroy(error, done) { if (!this.peer.destroyed) process.nextTick(() => this.peer.destroy()); done(error); } }));
  ends[0].peer = ends[1]; ends[1].peer = ends[0];
  for (const end of ends) end.on('error', () => undefined);
  return ends;
}

async function machine(t) {
  const seen = [];
  const server = http.createServer((request, response) => { seen.push(request.headers); response.end('engine ' + request.url); });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const listeners = new Set();
  const backend = {
    current: 'e'.repeat(64),
    start: async () => ({ phase: 'ready', url: `http://127.0.0.1:${port}`, version: 'a'.repeat(40) }),
    key() { return this.current; },
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { backend, port, seen, changed: () => { for (const listener of listeners) listener(); }, listeners };
}
const program = () => [process.execPath, require.resolve('./bridge-fixture.cjs')];
const get = (engine, path) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: engine.port, path, headers: engine.headers, agent: false }, async response => resolve(await text(response))).once('error', reject));

test('a device reaches the engine and its servers, and never sees the key', timeout, async t => {
  const { backend, seen, listeners } = await machine(t);
  const [near, far] = wires();
  let passed = '';
  const push = near.push.bind(near); near.push = bytes => { passed += bytes; return push(bytes); };
  serveDesktop(far, backend, program);
  const transport = await openDesktop(near, AbortSignal.timeout(10000));
  t.after(() => transport.close());
  const engine = await transport.engine();
  assert.equal(await get(engine, '/api/info'), 'engine /api/info');
  assert.equal(seen.length, 1);
  assert.equal(passed.includes('"told"'), true, 'the scripted bridge repeats what it was told');
  const service = createServer(socket => socket.on('error', () => undefined).end('service')); const port = await listen(service); t.after(() => service.close());
  const forward = await transport.forward(port, 0);
  assert.equal(forward.reachable, true);
  assert.equal(await text(connect(forward.port, '127.0.0.1')), 'service');
  const gone = transport.exited;
  await transport.close(); await gone;
  for (let tries = 0; listeners.size && tries < 200; tries++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(listeners.size, 0, 'the bridge has ended');
});

function viewer(t, link) {
  t.mock.method(ConnectAccount.prototype, 'link', link);
  const desktop = new ConnectDesktop({}, {}, {}, () => ['unused'], 'unused', async () => {}, async () => false);
  t.after(() => desktop.dispose());
  return desktop;
}

test('only an offline listing prompts the viewer to wait for the computer to come online', timeout, async t => {
  const desktop = viewer(t, async () => { throw new Error('private relay details'); });
  for (const online of [false, true]) {
    t.mock.method(ConnectAccount.prototype, 'snapshot', () => ({ phase: 'online', devices: [{ id: 'desktop', online }] }));
    await assert.rejects(desktop.connect({ host: { id: 'desktop' }, signal: AbortSignal.timeout(5000) }), error => {
      assert.equal(error.failure.transient, true);
      assert.equal(error.failure.stage, 'transport');
      assert.match(error.message, online ? /secure connection/ : /come online/);
      assert.doesNotMatch(error.message, /private relay details/);
      return true;
    });
  }
});

test('a pre-engine desktop greeting stops retries and explains the incompatible build', timeout, async t => {
  const [near, far] = wires();
  const desktop = viewer(t, async () => near);
  const opening = desktop.connect({ host: { id: 'desktop' }, signal: AbortSignal.timeout(5000), progress: () => undefined });
  // The earlier desktop sends newline-delimited JSON. TLS can split its first header.
  far.write('{"ty');
  far.write('pe":"hello","version":"' + 'a'.repeat(40) + '","ready":true}\n');
  await assert.rejects(opening, error => {
    assert.equal(error.failure.stage, 'runtime');
    assert.equal(error.failure.code, 'compatibility');
    assert.equal(error.failure.transient, false);
    assert.match(error.message, /same build on both computers/);
    return true;
  });
  assert.ok(near.destroyed);
});

test('losing an authenticated stream during startup stays retryable', timeout, async t => {
  const [near, far] = wires();
  const desktop = viewer(t, async () => near);
  const opening = desktop.connect({ host: { id: 'desktop' }, signal: AbortSignal.timeout(5000), progress: () => undefined });
  far.end();
  await assert.rejects(opening, error => error.failure.stage === 'runtime' && error.failure.transient && !error.message.includes('come online'));
});

test('a Connect server waits for explicit update approval and reports a startup failure', timeout, async t => {
  const [near, far] = wires();
  const desktop = viewer(t, async () => near);
  const orders = [];
  const other = bridge(far, far, () => undefined, (kind, _id, body) => {
    if (kind !== ORDER) return;
    orders.push(JSON.parse(body));
    other.news({ news: 'failed', code: 'engine-failed', message: 'The earlier database is busy.' });
  });
  const prompt = Promise.withResolvers();
  const opening = desktop.connect({
    host: { id: 'linux' }, signal: AbortSignal.timeout(5000), progress: () => undefined,
    waiting: (usage, update) => prompt.resolve({ usage, update }),
  });
  other.news({ news: 'waiting', earlier: true, usage: {} });
  const { usage, update } = await Promise.race([prompt.promise, opening]);
  assert.equal(usage.earlier, true);
  assert.deepEqual(orders, []);
  update();
  await assert.rejects(opening, error => error.message === 'The earlier database is busy.' && !error.failure.transient);
  assert.deepEqual(orders, [{ order: 'update' }]);
});

test('a new engine or a revoked device ends the connection', timeout, async t => {
  const { backend, changed } = await machine(t);
  for (const end of [far => { void far; backend.current = 'f'.repeat(64); changed(); }, far => far.destroy()]) {
    const [near, far] = wires();
    serveDesktop(far, backend, program);
    const transport = await openDesktop(near, AbortSignal.timeout(10000));
    changed();
    await transport.ping(AbortSignal.timeout(2000));
    end(far);
    await transport.exited;
  }
});

test('nothing is served without an engine, and waiting can be given up', timeout, async t => {
  const { backend } = await machine(t);
  const [near, far] = wires();
  serveDesktop(far, { ...backend, start: async () => ({ phase: 'failed', version: null, message: '' }), key: () => undefined }, program);
  await assert.rejects(openDesktop(near, AbortSignal.timeout(5000)));
  const [silent] = wires(), giveUp = new AbortController();
  const opening = openDesktop(silent, giveUp.signal);
  giveUp.abort(new Error('changed my mind'));
  await assert.rejects(opening, /changed my mind/);
  assert.equal(silent.destroyed, true);
});
