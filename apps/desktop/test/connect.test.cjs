const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

const { newIdentity, approveDevice, grantRoot, pairingCode } = require('../dist/connect/identity');
const { directory } = require('../dist/connect/directory');
const { authenticate } = require('../dist/connect/relay');
const { createWebSocketStream, WebSocketServer, WebSocket } = require('ws');
const account = 'github:123';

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
