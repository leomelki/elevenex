const assert = require('node:assert/strict');
const { get } = require('node:http');
const { randomBytes } = require('node:crypto');
const { openBrowser } = require('../phone-client/browser.cjs');

const agent = 'Trial ElevenexPhone/1 ElevenexConnect/1';

// Use a valid viewer route with the exact Origin, but no subprotocol proof.
async function refuseSocket(origin, scope, task) {
  const url = origin + '/phone/' + scope + '/api/desktop-browser/runtime/tasks/' + task + '/stream';
  const status = await new Promise((resolve, reject) => {
    const request = get(url, {
      signal: AbortSignal.timeout(5000), headers: {
        Origin: origin, 'User-Agent': agent, Upgrade: 'websocket', Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    request.on('error', reject);
    request.on('response', response => { response.resume(); resolve(response.statusCode); });
    request.on('upgrade', (_, socket) => { socket.destroy(); resolve(101); });
  });
  assert.equal(status, 403);
}

// Read the original HTML and lease passively. Do not patch fetch, bootstrap
// Angular manually or issue a second /open that would retire its own lease.
async function enter({ port, launch, id }, task) {
  const origin = 'http://127.0.0.1:' + port;
  let proof, lease, handshakes = 0, accepted = 0;
  const inspect = async (page, traffic) => {
    const wanted = new Map();
    const privateValue = text => [launch, id, 'ab'.repeat(32), 't'.repeat(43), 'github:123']
      .some(secret => text.includes(secret)) || /x-elevenex-(?:client-token|key)|PRIVATE KEY/i.test(text);
    const observe = async (_, method, params) => {
      const { requestId, response } = params;
      if (method === 'Network.webSocketWillSendHandshakeRequest' || method === 'Network.webSocketHandshakeResponseReceived') {
        const headers = (response ?? params.request).headers;
        const protocol = Object.entries(headers).find(([key]) => key.toLowerCase() === 'sec-websocket-protocol');
        if (!proof || protocol?.[1] !== 'elevenex.' + proof || response && response.status !== 101)
          traffic.fail('WebSocket handshake did not bind the document proof.');
        if (response) accepted++;
        else handshakes++;
      }
      if (method === 'Network.responseReceived') {
        const path = new URL(response.url).pathname;
        if (path === '/phone/' || path === '/phone/open') wanted.set(requestId, path);
      }
      if (method !== 'Network.loadingFinished' || !wanted.has(requestId)) return;
      const path = wanted.get(requestId);
      wanted.delete(requestId);
      try {
        const { body, base64Encoded } = await page.debugger.sendCommand('Network.getResponseBody', { requestId });
        assert.ok(!base64Encoded && !privateValue(body));
        if (path === '/phone/') {
          const markers = [...body.matchAll(/<meta name="elevenex-connect" content="([a-f0-9]{64})">/g)];
          assert.equal(markers.length, 1);
          assert.match(body, /<script src="main-[\w-]{8}\.js" type="module"/);
          proof = markers[0][1];
        } else {
          const result = JSON.parse(body);
          const { machineId, scope } = result;
          assert.ok(/^[a-f0-9]{64}$/.test(machineId));
          assert.deepEqual(result, { name: 'Desktop', machineId, scope: {
            id: scope.id, backendSha: '1234567890'.repeat(4), environment: { kind: 'remote', hostId: machineId },
          } });
          lease = result;
        }
      } catch { traffic.fail('Invalid or sensitive Connect ' + (path === '/phone/' ? 'HTML' : 'lease')); }
    };
    page.debugger.on('message', observe);
    await page.debugger.sendCommand('Network.enable');
    return () => page.debugger.off('message', observe);
  };
  const request = async (path, headers, method = 'GET') => {
    const response = await fetch(origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': agent, ...headers },
      body: method === 'POST' ? '{}' : undefined,
    });
    await response.body?.cancel();
    return response.status;
  };
  assert.equal(await request('/phone/', {}), 403);
  const browser = await openBrowser({ origin, listen: '127.0.0.1' }, { launch, inspect });
  const { traffic, until } = browser;
  try {
    await until('Angular workspace lease', () => proof && lease && traffic.scope() && traffic.streams.size);
    assert.ok(proof === traffic.proof && proof !== lease.machineId && lease.scope.id === traffic.scope());
    await refuseSocket(origin, traffic.scope(), task);
    assert.equal(await request('/phone/', { 'X-Elevenex-Launch': launch }), 403);
    const path = '/phone/' + traffic.scope() + '/api/desktop-workspace/tasks/' + task;
    const document = { 'X-Elevenex-Document': proof }, phone = { 'X-Elevenex-Phone': '1' };
    const valid = { ...document, ...phone };
    assert.equal(await request(path, valid), 200);
    for (const bad of [phone, document, { ...phone, 'X-Elevenex-Document': launch }, { ...valid, Cookie: 'a=b' }])
      assert.equal(await request(path, bad), 403);
    const close = '/phone/' + traffic.scope() + '/close';
    for (const bad of [{}, { Origin: 'null' }])
      assert.equal(await request(close, { ...valid, ...bad, 'Content-Type': 'application/json' }, 'POST'), 403);
    assert.equal(await request('/phone/' + traffic.scope() + '/api/desktop-client/sessions', valid), 403);
    async function stopped() {
      await until('closed event streams', () => !traffic.streams.size);
      await assert.rejects(request(path, valid), error => error.cause?.code === 'ECONNREFUSED');
      traffic.check();
      assert.equal(accepted, handshakes);
      assert.ok(!traffic.sockets.size || accepted >= traffic.sockets.size);
      assert.equal(traffic.documents.size, 1);
      assert.equal(traffic.scopes.size, 1);
      assert.deepEqual(traffic.statuses('/phone/open'), [200]);
      assert.deepEqual(traffic.statuses('/phone/pair'), []);
    }
    return { ...browser, machineId: lease.machineId, stopped };
  } catch (error) {
    browser.dispose();
    throw error;
  }
}

module.exports = { enter };
