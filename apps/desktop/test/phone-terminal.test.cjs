const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const test = require('node:test');
const { host, loopback } = require('./phone-fixture.cjs');

test('the browser gateway forwards a guarded close to the selected remote engine once', async t => {
  const path = '/api/desktop-workspace/tasks/4/terminals/2';
  const generation = randomUUID(), stale = randomUUID(), older = randomUUID();
  const calls = [];
  const version = 'b'.repeat(40), machineId = randomUUID();
  const engine = createServer(async (req, res) => {
    const reply = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/api/info') return reply(200, { backendSha: version, machineId });
    if (req.url === '/api/desktop-client/sessions') {
      if (req.method === 'DELETE') return res.writeHead(204).end();
      const issuedAt = Date.now();
      res.setHeader('Date', new Date(issuedAt).toUTCString());
      return reply(200, { token: 'c'.repeat(64), expiresAt: issuedAt + 900_000 });
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    calls.push({ method: req.method, url: req.url, body, authorization: req.headers.authorization });
    if (body?.generation === stale) return reply(409, { code: 'stale-terminal', message: 'The terminal restarted.' });
    if (body?.generation === older) return reply(400, { message: 'Invalid request.' });
    return reply(200, { accepted: true, owner: 'private' });
  });
  engine.listen(0, loopback);
  await once(engine, 'listening');
  t.after(() => new Promise(resolve => engine.close(resolve)));
  const f = await host(t, {
    identity: 'fixture', url: 'http://' + loopback + ':' + engine.address().port, version,
    headers: { Authorization: 'Bearer tunnel' }, environment: { kind: 'remote', hostId: 'private' },
  });
  await f.enroll();
  const close = generation => ({ type: 'close', generation });
  for (const json of [{ type: 'close' }, close('bad'), { ...close(generation), owner: generation }, { ...close(generation), taskId: 5 }]) {
    assert.equal((await f.call(path, { json })).status, 400);
  }
  assert.equal((await f.call(path + '?force=1', { json: close(generation) })).status, 400);
  const conflict = await f.call(path, { json: close(stale) });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, 'stale-terminal');
  assert.equal((await f.call(path, { json: close(older) })).status, 400);
  assert.deepEqual((await f.call(path, { json: close(generation) })).json, { accepted: true });
  assert.deepEqual(calls, [stale, older, generation].map(id => ({
    method: 'POST', url: path, body: close(id), authorization: 'Bearer tunnel',
  })));
});
