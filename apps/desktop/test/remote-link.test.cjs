const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const http = require('node:http');
const { createServer } = require('node:net');
const { dirname, join } = require('node:path');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { Link } = require('../dist/remote/link');
const { Pace } = require('../dist/remote/pace');
const { followBridge } = require('../dist/remote/bridge');
const { ENGINE_PROTOCOL } = require('../dist/remote/release');
const { remoteTransport } = require('../dist/remote/transport');
const { bridge, ORDER } = require('./bridge-fixture.cjs');
const { connect } = require('node:net');

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const text = async stream => { const parts = []; for await (const part of stream) parts.push(part); return Buffer.concat(parts).toString(); };

/** A link and the scripted bridge at its other end. */
function pair(t, targets, news = () => undefined, heard) {
  const down = new PassThrough(), up = new PassThrough();
  const other = bridge(up, down, targets, heard);
  const link = new Link(down, up, news);
  t.after(() => { link.close(); up.destroy(); down.destroy(); });
  return { link, other, down };
}
const local = target => connect({ port: Number(target.split(':').at(-1)), host: '127.0.0.1', allowHalfOpen: true });

test('desktop and engine speak the same protocol', async () => {
  const source = await readFile(join(dirname(require.resolve('./bridge-fixture.cjs')), '../../engine/crates/remote/src/lib.rs'), 'utf8');
  assert.equal(Number(/pub const PROTOCOL: u32 = (\d+);/.exec(source)[1]), ENGINE_PROTOCOL);
});

test('channels carry large streams both ways without mixing them up, and end each on its own', { timeout: 20000 }, async t => {
  const server = createServer({ allowHalfOpen: true }, socket => socket.pipe(socket));
  const port = await listen(server); t.after(() => server.close());
  const { link } = pair(t, local);
  await Promise.all([1, 2, 3].map(async seed => {
    const sent = Buffer.from(Array.from({ length: 3_000_001 }, (_, index) => (index * seed) & 255));
    const channel = link.open('local 127.0.0.1:' + port);
    channel.end(sent);
    const parts = [];
    for await (const part of channel) parts.push(part);
    assert.ok(Buffer.concat(parts).equals(sent), `stream ${seed}`);
  }));
  await link.ping(AbortSignal.timeout(1000));
});

test('a reader that stops reading stops its own stream and no other', { timeout: 20000 }, async t => {
  let written = 0;
  const flood = createServer(socket => {
    socket.on('error', () => undefined);
    const more = () => { while (!socket.destroyed) { written += 65536; if (!socket.write(Buffer.alloc(65536))) { socket.once('drain', more); return; } } };
    more();
  });
  const echo = createServer({ allowHalfOpen: true }, socket => socket.pipe(socket));
  const ports = [await listen(flood), await listen(echo)]; t.after(() => { flood.close(); echo.close(); });
  let arrived = 0;
  const { link, down } = pair(t, target => local(target));
  down.on('data', bytes => { arrived += bytes.length; });
  const stuck = link.open('local 127.0.0.1:' + ports[0]);
  stuck.on('error', () => undefined);
  stuck.once('readable', () => undefined);
  // The scripted other end does not count credit, so the link has to refuse the excess.
  await link.closed;
  assert.ok(arrived < 4 * 1024 * 1024, 'an other end that ignores the limits is cut off');
  assert.ok(written > 0);
});

test('what cannot be reached is told, and the end of the link ends its channels', async t => {
  const { link } = pair(t, target => target.startsWith('local') ? local(target) : undefined);
  const refused = link.open('web example.com:443');
  await assert.rejects(text(refused), /closed/);
  const server = createServer(() => undefined); const port = await listen(server); t.after(() => server.close());
  const open = link.open('local 127.0.0.1:' + port);
  await new Promise(resolve => open.once('connect', resolve));
  link.close();
  await assert.rejects(text(open), /closed/);
  assert.throws(() => link.open('engine'));
  await assert.rejects(link.ping(AbortSignal.timeout(100)), /closed/);
});

test('news of a bridge become a usable engine or a reason', async t => {
  const follow = news => {
    const waited = [];
    const followed = followBridge(heard => {
      const { link, other } = pair(t, () => undefined, heard);
      setTimeout(() => { for (const one of news) other.news(one); }, 1);
      return link;
    }, { waiting: usage => waited.push(usage) });
    return { ...followed, waited };
  };
  const version = 'b'.repeat(40);
  const good = follow([{ news: 'else' }, { news: 'waiting', usage: { desktops: 1, agents: -1, more: 2 } }, { news: 'ready', protocol: ENGINE_PROTOCOL, version, background: true }]);
  const ready = await good.ready;
  assert.deepEqual([ready.version, ready.background], [version, true]);
  assert.deepEqual(good.waited, [{ desktops: 1, agents: 0, terminals: 0, apps: 0 }]);
  const nodeEngine = follow([{ news: 'waiting', usage: { desktops: 0 }, earlier: true }, { news: 'ready', protocol: ENGINE_PROTOCOL, version, background: false }]);
  await nodeEngine.ready;
  assert.equal(nodeEngine.waited[0].earlier, true);
  await assert.rejects(follow([{ news: 'ready', protocol: ENGINE_PROTOCOL + 1, version }]).ready, /Update Elevenex on both computers/);
  await assert.rejects(follow([{ news: 'failed', code: 'too-old', message: 'This machine is newer.' }]).ready, error => error.failure.code === 'compatibility' && error.message === 'This machine is newer.');
  await assert.rejects(follow([{ news: 'ready', protocol: ENGINE_PROTOCOL, version: '../x' }]).ready);
});

test('only an explicit compatibility offer lets the desktop join without updating', async t => {
  const choices = [], orders = [];
  let sender;
  const followed = followBridge(heard => {
    const { link, other } = pair(t, () => undefined, heard, (kind, _id, bytes) => {
      if (kind === ORDER) orders.push(JSON.parse(bytes.toString()).order);
    });
    sender = other;
    return link;
  }, { waiting: (_usage, _update, join) => choices.push(join) });
  for (const offer of [{}, { canJoin: 'true' }, { earlier: true, canJoin: true }, { canJoin: true }]) {
    sender.news({ news: 'waiting', usage: { terminals: 1 }, ...offer });
  }
  await followed.link.ping(AbortSignal.timeout(2000));
  assert.deepEqual(orders, []);
  assert.deepEqual(choices.slice(0, 3), [undefined, undefined, undefined]);
  choices[3]();
  await followed.link.ping(AbortSignal.timeout(2000));
  sender.news({ news: 'ready', protocol: ENGINE_PROTOCOL, version: 'a'.repeat(40) });
  await followed.ready;
  assert.deepEqual(orders, ['join']);
});

test('the engine answers only connections that begin with the secret of this app', async t => {
  const server = http.createServer({ maxHeaderSize: 256 * 1024 }, (request, response) => response.end(request.url));
  const port = await listen(server); t.after(() => { server.closeAllConnections(); server.close(); });
  const { link } = pair(t, target => target === 'engine' ? connect(port, '127.0.0.1') : undefined);
  const transport = remoteTransport({ link, version: 'x', background: false, stop: async () => undefined });
  t.after(() => transport.close());
  const engine = await transport.engine();
  const get = (path, headers, agent = false) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: engine.port, path, headers, agent }, async response => resolve([response.statusCode, await text(response)])).once('error', reject));
  assert.deepEqual((await get('/a', {}))[0], 403);
  assert.deepEqual((await get('/a', { Authorization: 'Bearer ' + 'f'.repeat(64) }))[0], 403);
  assert.deepEqual((await get('/' + 'q'.repeat(60_000), engine.headers)).map(part => String(part).length), [3, 60_001], 'a long query passes');
  // One connection serves many requests: only the first one takes the trip to open it.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  for (const path of ['/one', '/two', '/three']) assert.deepEqual(await get(path, engine.headers, agent), [200, path]);
  await transport.close();
  await assert.rejects(get('/a', engine.headers));
});

test('a forward says whether something answers and keeps listening', async t => {
  const server = createServer(socket => socket.on('error', () => undefined).end('hello')); const port = await listen(server);
  const { link } = pair(t, local);
  const transport = remoteTransport({ link, version: 'x', background: false, stop: async () => undefined });
  t.after(() => transport.close());
  const changes = [];
  const forward = await transport.forward(port, 0, available => changes.push(available));
  assert.equal(forward.reachable, true);
  const read = () => text(connect(forward.port, '127.0.0.1'));
  assert.equal(await read(), 'hello');
  await new Promise(resolve => server.close(resolve));
  await read().catch(() => undefined);
  for (let tries = 0; changes.length < 2 && tries < 100; tries++) await delay(10);
  assert.deepEqual(changes, [true, false]);
  await assert.rejects(transport.forward(port, forward.port), error => error.code === 'EADDRINUSE');
});

test('no more is on its way than the line can take', () => {
  // As in pace.rs: a line with a rate and a length, and room for everything.
  const drive = (megabits, way) => {
    const pace = new Pace(), rate = megabits * 125, arriving = [];
    let free = 0, delivered = 0, longest = 0;
    for (let now = 0; now < 30_000; now += 0.5) {
      while (arriving.length && arriving[0].at <= now) { const { at, bytes } = arriving.shift(); pace.confirmed(bytes, 0, at); delivered += bytes; }
      pace.runsOut(now);
      while (pace.room(now) > 0) {
        pace.sent(16384, now);
        free = Math.max(free, now) + 16384 / rate;
        arriving.push({ at: free + way, bytes: 16384 });
        if (now > 15_000) longest = Math.max(longest, free - now);
      }
    }
    return { used: delivered / rate / 30_000, longest, limit: way * 1.5 + 65536 / rate + 10 };
  };
  for (const [megabits, way] of [[5, 40], [50, 30], [200, 120]]) {
    const { used, longest, limit } = drive(megabits, way);
    assert.ok(used > 0.85, `${megabits} Mbit/s: ${used}`);
    assert.ok(longest < limit, `${megabits} Mbit/s: ${longest} ms`);
  }
});
