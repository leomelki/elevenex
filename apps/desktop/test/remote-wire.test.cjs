const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer, connect } = require('node:net');
const { PassThrough } = require('node:stream');
const { once } = require('node:events');
const { setImmediate } = require('node:timers');
const { setTimeout: delay } = require('node:timers/promises');
const { Wire, SocketChannels } = require('../dist/remote/wire');

async function listen(server, host = '127.0.0.1') {
  server.listen(0, host); await once(server, 'listening'); return server.address().port;
}

async function tunnel(t, serve, prefetched, serviceHost = '127.0.0.1', collision = false) {
  const toRemote = new PassThrough(); const toLocal = new PassThrough();
  const local = new Wire(toLocal, toRemote); const remote = new Wire(toRemote, toLocal);
  const localChannels = new SocketChannels(local); const remoteChannels = new SocketChannels(remote);
  const sockets = new Set();
  const service = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => undefined); serve(socket);
  });
  const remotePort = await listen(service, serviceHost);
  const unrelated = collision ? createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.end('unrelated');
  }) : null;
  if (unrelated) {
    unrelated.listen(remotePort, '127.0.0.1'); await once(unrelated, 'listening');
  }
  remote.on('message', frame => { if (frame.type === 'open') remoteChannels.accept(frame.id, frame.port, '', frame.host); });
  const forward = createServer({ allowHalfOpen: true }, socket => {
    if (prefetched) socket.unshift(prefetched);
    localChannels.open(socket, remotePort, undefined, serviceHost);
  }); const port = await listen(forward);
  const client = connect(port, '127.0.0.1'); client.on('error', () => undefined);
  t.after(async () => {
    client.destroy(); localChannels.dispose(); remoteChannels.dispose(); local.close(); remote.close();
    for (const socket of sockets) socket.destroy();
    await Promise.all([new Promise(resolve => service.close(resolve)), new Promise(resolve => forward.close(resolve))]);
    if (unrelated) await new Promise(resolve => unrelated.close(resolve));
  });
  await once(client, 'connect');
  return { client, local, remote, toRemote, toLocal, port, sockets, localChannels, remoteChannels };
}

test('TCP half-close preserves a complete response after the request EOF', { timeout: 5000 }, async t => {
  const response = Buffer.alloc(2 * 1024 * 1024, 0xab);
  const { client } = await tunnel(t, socket => {
    socket.resume(); socket.once('end', () => socket.end(response));
  });
  const received = [];
  client.on('data', bytes => received.push(bytes));
  const closed = once(client, 'close'); client.end('request'); await closed;
  const bytes = Buffer.concat(received);
  assert.equal(bytes.length, response.length);
  assert.ok(bytes.equals(response));
});

test('service forwards reach an IPv6-only loopback listener', { timeout: 5000 }, async t => {
  const { client } = await tunnel(t, socket => {
    socket.once('data', () => socket.end('ipv6 response'));
  }, undefined, '::1');
  const chunks = [];
  client.on('data', bytes => chunks.push(bytes));
  const ended = once(client, 'end');
  client.end('request');
  await ended;
  assert.equal(Buffer.concat(chunks).toString(), 'ipv6 response');
});

test('an exact IPv6 target cannot accidentally connect to an unrelated IPv4 service on the same port', { timeout: 5000 }, async t => {
  const { client } = await tunnel(t, socket => socket.once('data', () => socket.end('owned')), undefined, '::1', true);
  const chunks = []; client.on('data', bytes => chunks.push(bytes));
  const ended = once(client, 'end'); client.end('request'); await ended;
  assert.equal(Buffer.concat(chunks).toString(), 'owned');
});

test('wire rejects non-loopback targets while preserving old frames without an address', () => {
  for (const host of ['example.com', '192.168.1.2', '0.0.0.0', '::', '127.0.0.999']) {
    const input = new PassThrough(), output = new PassThrough(), wire = new Wire(input, output);
    let closed = false;
    wire.on('closed', () => { closed = true; });
    input.write(JSON.stringify({ type: 'open', id: 1, port: 4200, host }) + '\n');
    assert.equal(closed, true);
    wire.close(); input.destroy(); output.destroy();
  }
  const input = new PassThrough(), output = new PassThrough(), wire = new Wire(input, output);
  const received = []; wire.on('message', frame => received.push(frame));
  input.write(JSON.stringify({ type: 'open', id: 1, port: 4200 }) + '\n');
  input.write(JSON.stringify({ type: 'open', id: 2, port: 4200, host: '::1' }) + '\n');
  assert.equal(received.length, 2);
  assert.equal(received[1].host, '::1');
  wire.close(); input.destroy(); output.destroy();
});

test('a tunnel pipelines a bounded window while acknowledgements are delayed', { timeout: 5000 }, async t => {
  const { client, toRemote, toLocal, remote } = await tunnel(t, socket => socket.resume());
  const frames = []; const held = [];
  // Hold only ACKs, preserving the actual TCP open handshake. A single-frame
  // stop-and-wait transport cannot use the available bandwidth on a distant host.
  const send = remote.send.bind(remote);
  remote.send = frame => { if (frame.type === 'ack') held.push(frame); else return send(frame); };
  remote.on('message', frame => { if (frame.type === 'data') frames.push(frame); });
  const transferred = new Promise(resolve => remote.on('message', () => {
    if (frames.length >= 4) resolve();
  }));
  client.write(Buffer.alloc(2 * 1024 * 1024, 0xee));
  await transferred;
  await delay(30);
  assert.equal(frames.reduce((total, frame) => total + Buffer.byteLength(frame.data, 'base64'), 0), 512 * 1024, 'the unacknowledged byte window is bounded');
  assert.ok(frames.every(frame => Buffer.byteLength(frame.data, 'base64') <= 65536));
  assert.ok(toRemote.writableLength <= 4 * 1024 * 1024);
  assert.ok(toLocal.writableLength <= 4 * 1024 * 1024);
  for (const ack of held) send(ack);
});

test('large prefetched socket chunks are split without truncation', { timeout: 5000 }, async t => {
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0x73);
  const { client, remote } = await tunnel(t, socket => socket.pipe(socket), bytes);
  let largest = 0;
  remote.on('message', frame => { if (frame.type === 'data') largest = Math.max(largest, Buffer.byteLength(frame.data, 'base64')); });
  const chunks = []; let received = 0;
  await new Promise(resolve => client.on('data', chunk => {
    chunks.push(chunk); received += chunk.length; if (received === bytes.length) resolve();
  }));
  assert.ok(Buffer.concat(chunks).equals(bytes)); assert.ok(largest <= 65536);
});

test('a blocked shared transport bounds queued output and resumes all data after drain', { timeout: 5000 }, async t => {
  const { client, local, remote, toRemote } = await tunnel(t, socket => socket.pipe(socket));
  await new Promise(resolve => local.on('message', frame => { if (frame.type === 'opened') resolve(); }));
  let closed = false; local.once('closed', () => { closed = true; });
  toRemote.pause();
  const bytes = Buffer.alloc(4 * 1024 * 1024, 0x2f); let received = 0;
  const finished = new Promise(resolve => client.on('data', chunk => { received += chunk.length; if (received === bytes.length) resolve(); }));
  client.write(bytes); await delay(50);
  assert.ok(toRemote.writableLength <= 96 * 1024, 'backpressure stops adding data after a bounded frame');
  assert.equal(closed, false);
  toRemote.resume(); await finished;
  assert.equal(received, bytes.length); assert.ok(remote.listenerCount('message') > 0);
});

async function measureTransfer(t, ackDelay) {
  const { client, remote } = await tunnel(t, socket => socket.resume());
  const timers = new Set(); t.after(() => { for (const timer of timers) clearTimeout(timer); });
  const send = remote.send.bind(remote);
  remote.send = frame => {
    if (frame.type !== 'ack' || !ackDelay) return send(frame);
    const timer = setTimeout(() => { timers.delete(timer); send(frame); }, ackDelay); timers.add(timer);
  };
  const payload = Buffer.alloc(4 * 1024 * 1024);
  for (let offset = 0; offset < payload.length; offset += 4096) payload.writeUInt32LE(offset, offset);
  const chunks = [];
  let received = 0;
  const finished = new Promise(resolve => remote.on('message', frame => {
    if (frame.type !== 'data') return;
    const chunk = Buffer.from(frame.data, 'base64');
    chunks.push(chunk);
    received += chunk.length;
    if (received >= payload.length) resolve();
  }));
  const start = performance.now();
  client.write(payload);
  await finished;
  const elapsed = performance.now() - start;
  assert.ok(Buffer.concat(chunks).equals(payload), 'all bytes arrived in order');
  return Math.round(elapsed);
}

test('latency uses a byte window instead of one round trip per frame', { timeout: 5000 }, async t => {
  const ms = await measureTransfer(t, 40);
  t.diagnostic(`4 MiB with 40 ms ACK delay: ${ms} ms (fixture, not WAN throughput).`);
});

// Opt in to multiple real-time trials. Never use wall-clock numbers as CI thresholds.
if (process.env.ELEVENEX_TRANSFER_REPORT === '1') {
  test('transfer report for delayed acknowledgements', async t => {
    const results = new Map([0, 40, 120, 300].map(ms => [ms, []]));
    for (let trial = 1; trial <= 3; trial++) {
      for (const [ms, samples] of results) {
        await t.test(`trial ${trial}, ${ms} ms ACK delay`, { timeout: 15000 }, async child => {
          samples.push(await measureTransfer(child, ms));
        });
      }
    }
    for (const [ms, samples] of results) {
      const median = [...samples].sort((a, b) => a - b)[1];
      t.diagnostic(`transfer 4 MiB ack=${ms} ms samples=${samples.join(',')} median=${median} ms`);
    }
  });
}

test('channel saturation closes only the extra client and disposal releases every socket', { timeout: 5000 }, async t => {
  const { client, port, sockets, localChannels, remoteChannels } = await tunnel(t, socket => socket.pipe(socket));
  const clients = Array.from({ length: 63 }, () => connect(port, '127.0.0.1'));
  for (const socket of clients) socket.on('error', () => undefined);
  t.after(() => { for (const socket of clients) socket.destroy(); });
  await Promise.all(clients.map(socket => once(socket, 'connect')));
  while (sockets.size < 64) await delay(5);
  const extra = connect(port, '127.0.0.1'); extra.on('error', () => undefined); t.after(() => extra.destroy());
  await once(extra, 'close');
  const echoed = once(client, 'data'); client.write('still connected'); assert.equal((await echoed)[0].toString(), 'still connected');
  const closed = clients.map(socket => once(socket, 'close'));
  localChannels.dispose(); remoteChannels.dispose(); await Promise.all(closed);
  while (sockets.size) await delay(5);
  assert.equal(sockets.size, 0);
});

test('a stalled channel does not block another service on the same transport', { timeout: 5000 }, async t => {
  const { client, remote, port } = await tunnel(t, socket => socket.pipe(socket));
  const send = remote.send.bind(remote);
  remote.send = frame => { if (frame.type !== 'ack' || frame.id !== 1) return send(frame); };
  const stalled = new Promise(resolve => remote.on('message', frame => { if (frame.type === 'data' && frame.id === 1) resolve(); }));
  client.write(Buffer.alloc(2 * 1024 * 1024)); await stalled;
  const other = connect(port, '127.0.0.1'); other.on('error', () => undefined); t.after(() => other.destroy());
  const echoed = once(other, 'data'); other.write('independent service');
  assert.equal((await echoed)[0].toString(), 'independent service');
});

test('browser destinations resolve on the server, pin answers and reject private/rebound names', async t => {
  const dns = require('node:dns/promises');
  const { BrowserDestinations } = require('../dist/remote/browser-destination');
  let queries = 0, release;
  t.mock.method(dns, 'lookup', async host => {
    queries++;
    if (host === 'delayed.invalid') return new Promise(resolve => { release = resolve; });
    return host === 'public.invalid' ? [{ address: '1.1.1.1', family: 4 }] : [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }];
  });
  const destinations = new BrowserDestinations();
  assert.deepEqual(await destinations.resolve('public.invalid', 443), { host: 'public.invalid', port: 443, addresses: [{ address: '1.1.1.1', family: 4 }] });
  await assert.rejects(destinations.resolve('rebound.invalid', 443), /Private/);
  for (const host of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1']) await assert.rejects(destinations.resolve(host, 80), /Private/);
  assert.equal(queries, 2, 'IP literals never enter DNS');
  const pending = destinations.resolve('delayed.invalid', 443), coalesced = destinations.resolve('delayed.invalid', 80);
  assert.equal(queries, 3); destinations.close();
  release([{ address: '1.1.1.1', family: 4 }]);
  await assert.rejects(pending, /closed/); await assert.rejects(coalesced, /closed/);
});

test('SOCKS browser egress uses SSH byte channels and closes on transport loss without local fallback', { timeout: 5000 }, async t => {
  const { browserSocks } = require('@elevenex/browser-network');
  const toRemote = new PassThrough(), toLocal = new PassThrough();
  const local = new Wire(toLocal, toRemote), remote = new Wire(toRemote, toLocal);
  const clientChannels = new SocketChannels(local), serverChannels = new SocketChannels(remote);
  const serviceSockets = new Set();
  const service = createServer(socket => { serviceSockets.add(socket); socket.once('close', () => serviceSockets.delete(socket)); socket.on('error', () => {}); socket.pipe(socket); });
  const port = await listen(service);
  const destinations = [];
  remote.on('message', frame => { if (frame.type === 'browser-open') {
    destinations.push([frame.host, frame.port]);
    serverChannels.acceptBrowser(frame.id, frame.host, frame.port, async () => ({ host: '127.0.0.1', port }));
  } });
  const proxy = await browserSocks(async (host, port) => ({ host, port }), (socket, target, opened) => clientChannels.openBrowser(socket, target.host, target.port, opened));
  const socket = connect(proxy.port, '127.0.0.1'); socket.on('error', () => {});
  t.after(async () => { socket.destroy(); await proxy.close(); clientChannels.dispose(); serverChannels.dispose(); local.close(); remote.close(); for (const peer of serviceSockets) peer.destroy(); await new Promise(resolve => service.close(resolve)); });
  let data = once(socket, 'data'); socket.write(Buffer.from([5, 1, 0])); await data;
  const host = Buffer.from('remote-dns.invalid');
  const target = Buffer.alloc(7 + host.length); target.set([5, 1, 0, 3, host.length]); host.copy(target, 5); target.writeUInt16BE(443, target.length - 2);
  data = once(socket, 'data'); socket.write(target); assert.equal((await data)[0][1], 0);
  assert.deepEqual(destinations, [['remote-dns.invalid', 443]]);
  const opaque = Buffer.from([0x16, 3, 3, 0, 5, 0, 0xff, 4, 5, 6]);
  data = once(socket, 'data'); socket.write(opaque); assert.deepEqual((await data)[0], opaque, 'TLS bytes are tunneled without inspection');
  const closed = once(socket, 'close'); local.close(); await closed;
});

test('app media packets preserve arbitrary bytes across partial headers and adjacent JSON control frames', () => {
  const outgoing = new PassThrough(), input = new PassThrough(), wire = new Wire(input, outgoing);
  const chunks = [], frames = [];
  outgoing.on('data', chunk => chunks.push(chunk));
  wire.on('message', frame => frames.push(frame));
  const data = Buffer.from([0, 10, 255, 123, 125, 10]);
  wire.send({ type: 'data', id: 3, data });
  wire.send({ type: 'ack', id: 3, bytes: data.length });
  const bytes = Buffer.concat(chunks);
  assert.equal(bytes.readUInt32BE(5), data.length);
  assert.equal(bytes.indexOf(123, data.length + 9), data.length + 9);
  for (const byte of bytes) input.write(Buffer.of(byte));
  assert.deepEqual(frames, [{ type: 'data', id: 3, data }, { type: 'ack', id: 3, bytes: data.length }]);
  let closed = false; wire.once('closed', () => { closed = true; });
  const oversized = Buffer.alloc(9); oversized.writeUInt32BE(3, 1); oversized.writeUInt32BE(65537, 5);
  input.write(oversized); assert.ok(closed);
});

test('authenticated chat events use binary SSH frames when the remote bridge advertises support', { timeout: 5000 }, async t => {
  const { connectRemote } = require('../dist/remote/bootstrap');
  const { backendRelease } = require('../dist/backend/release');
  const version = 'b'.repeat(40);
  const eventPath = '/api/desktop-workspace/tasks/1/sessions/2/chat/events?loadingMode=progressive&opening=1';
  const responseBody = ': connected\n\ndata: example \u2665\n\n';
  const credentials = [];
  const service = require('node:http').createServer((request, response) => {
    credentials.push([request.headers.authorization, request.headers['x-elevenex-app-access']]);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(responseBody);
  });
  const port = await listen(service);
  t.after(() => new Promise(resolve => { service.close(resolve); service.closeAllConnections(); }));
  let nonce;
  t.mock.method(require('../dist/remote/runtime-install'), 'bootstrapScript', async (_release, currentNonce) => {
    nonce = currentNonce;
    return { command: '', payload: Buffer.from('fixture') };
  });

  for (const appBinary of [true, undefined]) {
    const opens = [], forwarded = [];
    const transport = await connectRemote({
      host: { id: 'fixture', name: 'Fixture', host: 'fixture' }, root: '', helper: '', interactive: false,
      release: backendRelease({ version, tag: `runtime-${version}` }, process.platform, process.arch),
      signal: AbortSignal.timeout(3000), ask: async () => null, progress: () => undefined,
      spawn: async () => {
        const stdin = new PassThrough(), stdout = new PassThrough();
        const stop = async () => { peer?.close(); stdin.destroy(); stdout.destroy(); };
        let peer;
        stdin.once('data', () => setImmediate(() => {
          peer = new Wire(stdin, stdout);
          const channels = new SocketChannels(peer);
          stdout.write(`EX11:${nonce}:runtime:start\n`);
          peer.send({ type: 'hello', version, instance: 'fixture', ready: true, agentForwarding: false, appViewerAccess: 'c'.repeat(64), appBinary });
          peer.on('message', frame => {
            if (frame.type === 'probe') peer.send({ type: 'probed', id: frame.id, available: true });
            if (frame.type === 'open') {
              opens.push(frame);
              channels.accept(frame.id, port, '', undefined, undefined, frame.appBinary === true);
            }
            if (frame.type === 'data') forwarded.push(frame);
          });
        }));
        return { child: { stdin, stdout, exitCode: null }, exited: new Promise(() => {}), diagnostics: () => '', stop };
      },
    });
    t.after(() => transport.close());
    const forward = await transport.forward(0, 0);
    const url = `http://127.0.0.1:${forward.port}`;
    assert.equal((await fetch(url + eventPath)).status, 403);
    assert.equal(opens.length, 0);
    for (const path of [eventPath, eventPath.replace('/api/', '/api/client/v1/'), '/api/info']) {
      const reply = await fetch(url + path, { headers: { Authorization: forward.authorization, 'X-Elevenex-App-Access': 'forged' } });
      assert.equal(reply.status, 200);
      assert.equal(await reply.text(), responseBody);
    }
    assert.deepEqual(opens.map(frame => frame.appBinary), [appBinary, appBinary, undefined]);
    assert.ok(forwarded.some(frame => frame.id === opens[0].id));
    assert.ok(forwarded.every(frame => Buffer.isBuffer(frame.data) === (frame.id !== opens[2].id && appBinary === true)));
  }
  assert.deepEqual(credentials, Array.from({ length: 6 }, () => [undefined, undefined]));
});

test('a blocked media channel yields the next SSH drain to another ready socket', () => {
  const wire = new (require('node:events').EventEmitter)();
  const writes = [];
  wire.writable = false;
  wire.send = frame => {
    if (frame.type !== 'data') return;
    assert.ok(wire.writable);
    writes.push(frame);
    wire.writable = false;
  };
  const channels = new SocketChannels(wire);
  const media = new PassThrough(), terminal = new PassThrough();
  let noDelay = false;
  media.setNoDelay = enabled => { noDelay = enabled; };
  try {
    channels.open(media, 0, undefined, undefined, true);
    assert.equal(noDelay, true);
    channels.open(terminal, 4152);
    wire.emit('message', { type: 'opened', id: 1 });
    wire.emit('message', { type: 'opened', id: 2 });
    media.write(Buffer.alloc(512 * 1024));
    terminal.write(Buffer.from('keypress'));
    for (let turn = 0; turn < 3; turn++) {
      wire.writable = true; wire.emit('drain');
    }
    assert.deepEqual(writes.map(frame => frame.id), [1, 2, 1]);
    assert.ok(Buffer.isBuffer(writes[0].data));
    assert.equal(writes[1].data, Buffer.from('keypress').toString('base64'));
  } finally { channels.dispose(); media.destroy(); terminal.destroy(); }
});
