const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');

const { newIdentity, approveDevice, grantRoot, pairingCode } = require('../dist/connect/identity');
const { directory } = require('../dist/connect/directory');
const { authenticate } = require('../dist/connect/relay');
const { createWebSocketStream, WebSocketServer, WebSocket } = require('ws');
const account = 'github:123';
const { ConnectDesktop } = require('../dist/connect/desktop');
const { ConnectAccount } = require('../dist/connect/account');
const relay = require('../dist/connect/relay');
const vault = require('../dist/connect/vault');

async function desktopFixture(t, { sharing, confirm = async () => true, save, offline = false } = {}) {
  const local = newIdentity(), visitor = newIdentity();
  const session = { identity: local, account, root: local.id, token: 't'.repeat(43), confirmed: true, sharing };
  let saved = JSON.stringify(session);
  const store = {
    load: async () => saved,
    save: async value => { await save?.(value); saved = value; },
  };
  const host = { id: local.id, name: 'Local', host: 'desktop', online: true, pending: false, grant: null };
  const guest = { ...host, name: 'Guest', id: visitor.id, host: null,
    grant: approveDevice(local, account, local.id, null, visitor.id) };
  const received = [], sent = [];
  const socket = new EventEmitter();
  socket.send = text => sent.push(JSON.parse(text));
  socket.terminate = () => socket.emit('close');
  const message = data => socket.emit('message', JSON.stringify(data));
  t.mock.method(vault, 'deviceStore', () => store);
  t.mock.method(relay, 'request', async path => {
    if (path === 'revoke') return {};
    if (offline) throw Error('Disconnected');
    assert.equal(path, 'devices');
    return { account, devices: [host, guest] };
  });
  t.mock.method(relay, 'relay', () => socket);
  t.mock.method(relay, 'tunnel', async (_identity, _token, _peer, signal) => {
    received.push(signal);
    throw Error('No live shell in this test');
  });
  const remote = { updateDevices: rows => assert.deepEqual(rows, [], 'viewer must stay out of machine cards') };
  const app = new ConnectDesktop(remote, {}, {}, 'unused', async () => {}, confirm);
  t.after(() => app.dispose());
  await app.load();
  const action = (enabled, id = local.id) => app.action({kind:'set-sharing', enabled, id}, 42);
  const incoming = () => message({ kind: 'incoming', ticket: 'x'.repeat(43), id: visitor.id });
  const ack = sequence => message({ kind:'published', sequence });
  await nextTurn();
  if (!offline) message({kind:'hosting', nonce:'n'.repeat(43)});
  return { app, store, action, saved: () => JSON.parse(saved), incoming, sent, received, ack, local, visitor, socket };
}

test('existing sign-ins, server assertions and canceled native confirmation cannot grant hosting', async t => {
  const confirm = t.mock.fn(async () => false);
  const { app, action, incoming, received, sent, ack, visitor } = await desktopFixture(t, { confirm });
  assert.equal(app.snapshot().sharing, 'off');
  assert.equal(sent[0].host, null);
  ack(1);
  incoming();
  await action(true, visitor.id);
  await assert.rejects(action(false, visitor.id));
  await assert.rejects(action('true'));
  assert.equal(confirm.mock.callCount(), 0);
  await action(true);
  assert.deepEqual(confirm.mock.calls[0].arguments, [42, account]);
  incoming();
  assert.equal(received.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(app.snapshot().sharing, 'off');
});

test('hosting needs a current acknowledgement and stop cancels pending and established inbound leases', async t => {
  const { app, action, ack, sent, saved, incoming, received, socket } = await desktopFixture(t);
  await action(true);
  assert.equal(saved().sharing, true);
  assert.equal(sent[1].host, 'desktop');
  assert.equal(app.snapshot().sharing, 'starting');
  incoming(); assert.equal(received.length, 0);
  ack(2);
  assert.equal(app.snapshot().sharing, 'on');
  incoming();
  assert.equal(received.length, 1);
  const stop = action(false);
  assert.equal(received[0].aborted, true);
  await stop;
  assert.equal(saved().sharing, false);
  ack(2); incoming();
  assert.equal(received.length, 1);
  await action(true);
  ack(4); incoming();
  assert.equal(received.length, 2);
  socket.terminate();
  assert.equal(received[1].aborted, true);
  incoming();
  assert.equal(received.length, 2);
});

test('stop wins even while the enable permission is being written in a different window', async t => {
  const writing = Promise.withResolvers(), proceed = Promise.withResolvers();
  const { app, action, sent, local, saved } = await desktopFixture(t, {
    save: async value => { if (JSON.parse(value).sharing) { writing.resolve(); await proceed.promise; } },
  });
  const enable = action(true);
  await writing.promise;
  const stop = app.action({ kind: 'set-sharing', id: local.id, enabled: false }, 22);
  proceed.resolve();
  await Promise.all([stop, enable]);
  assert.ok(sent.every(frame => frame.host === null));
  assert.equal(saved().sharing, false);
  assert.equal(app.snapshot().sharing, 'off');
});

test('offline opt-out persists without asking the relay or the native confirmation', async t => {
  const { app, action, saved } = await desktopFixture(t, { sharing: true, offline: true });
  assert.equal(app.snapshot().sharing, 'paused');
  await action(false);
  assert.equal(app.snapshot().sharing, 'off');
  assert.equal(saved().sharing, false);
});

test('failed opt-out storage during shutdown discards the old credential before disposal completes', async t => {
  const { app, action, saved } = await desktopFixture(t, {
    sharing: true, save: async value => { if (value !== null) throw Error('Keychain unavailable'); },
  });
  const stopping = action(false);
  await app.dispose();
  await stopping;
  assert.equal(saved(), null);
});

test('only the installed headless service publishes as a server', async t => {
  const { app, store, socket, sent } = await desktopFixture(t);
  await app.dispose();
  const linux = new ConnectAccount({ service: 'host', store, name: 'Linux', open: async () => {}, changed: () => {}, incoming: () => {} });
  t.after(() => linux.dispose());
  await linux.load();
  await nextTurn();
  socket.emit('message', JSON.stringify({kind:'hosting',nonce:'f'.repeat(43)}));
  assert.deepEqual(sent.map(row => row.host), [null,'server']);
});

test('device approval binds the chain, account and destination even after root sign-out', () => {
  const root = newIdentity(), a = newIdentity(), b = newIdentity();
  const first = approveDevice(root, account, root.id, null, a.id);
  const second = approveDevice(a, account, root.id, first, b.id);
  assert.equal(grantRoot(account, b.id, second), root.id);
  assert.throws(() => grantRoot('google:123', b.id, second));
  assert.throws(() => grantRoot(account, root.id, second));
  const pin = { account, root: root.id };
  const entry = (identity, grant) => ({ id: identity.id, grant, name: 'PC', online: true, pending: false });
  const result = directory({ account, devices: [entry(a, first), entry(b, second)] }, b.id, pin);
  assert.equal(result.devices[1].code, pairingCode(account, root.id, b.id));
  assert.throws(() => directory({ account, devices: [entry(b, null)] }, b.id, pin));
  assert.throws(() => directory({ account, devices: [entry(b, second), entry(a, null)] }, b.id, pin));
});

for (const incorrect of ['neither', 'client', 'host']) {
  test('mutual TLS over WebSocket with incorrect pin on ' + incorrect, { timeout: 5000 }, async t => {
    const host = newIdentity(), viewer = newIdentity(), fake = newIdentity();
    const web = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    t.after(() => { abort.abort(); for (const ws of web.clients) ws.terminate(); web.close(); });
    await once(web, 'listening');
    const accepted = once(web, 'connection');
    const ws = new WebSocket('ws://127.0.0.1:' + web.address().port);
    t.after(() => ws.terminate());
    const client = authenticate(createWebSocketStream(ws), false, viewer, incorrect === 'client' ? fake.id : host.id, abort.signal);
    const [remote] = await accepted;
    const server = authenticate(createWebSocketStream(remote), true, host, incorrect === 'host' ? fake.id : viewer.id, abort.signal);
    if (incorrect !== 'neither') {
      const results = await Promise.allSettled([client, server]);
      assert.equal(results[incorrect === 'client' ? 0 : 1].status, 'rejected');
      return;
    }
    const [outbound, inbound] = await Promise.all([client, server]);
    const received = once(inbound, 'data');
    outbound.write('private');
    assert.equal((await received)[0].toString(), 'private');
    const closed = once(inbound, 'close');
    abort.abort();
    await closed;
  });
}
