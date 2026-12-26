// Run with connect-network.sh on an isolated Linux runner. Compare established
// endpoint transports without OAuth, SSH provisioning, DNS or public transit.
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { once } = require('node:events');
const { createServer: http } = require('node:http');
const { createServer: https } = require('node:https');
const { createServer: tcp } = require('node:net');
const { networkInterfaces } = require('node:os');
const { Duplex } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { WebSocket, WebSocketServer, createWebSocketStream } = require('ws');
const { openDesktop, serveDesktop } = require('../dist/connect/transport');
const { authenticate } = require('../dist/connect/relay');
const { newIdentity, fingerprint } = require('../dist/connect/identity');
const { RemoteConnection } = require('../dist/remote/connection');
const { Wire, SocketChannels } = require('../dist/remote/wire');

const command = promisify(execFile);
const version = 'a'.repeat(40);
const access = 'b'.repeat(64);
const host = '127.0.0.1';
const fixture = { phase: 'ready', url: 'http://127.0.0.1:23002', version };
const backend = { start: async () => fixture, snapshot: () => fixture, codeAccess: () => access, subscribe: () => () => {} };
const bulk = Buffer.alloc(4 * 1024 * 1024, 0xab);
const server = newIdentity(), viewer = newIdentity(), relay = newIdentity();
const profile = ['delay', '40ms', '4ms', 'loss', '0.3%', 'rate', '20mbit', 'limit', '256'];
const roaming = ['delay', '120ms', '10ms', 'loss', '1%', 'rate', '8mbit', 'limit', '256'];
const qdisc = (...args) => command('tc', ['qdisc', 'replace', 'dev', 'lo', 'parent', '1:3', 'handle', '30:', 'netem', ...args]);
async function counters() {
  const { stdout } = await command('tc', ['-s', '-j', 'qdisc', 'show', 'dev', 'lo']);
  return JSON.parse(stdout).find(item => item.kind === 'netem');
}
const listen = async (socket, port) => { socket.listen(port, host); await once(socket, 'listening'); };

// An already-installed SSH engine. Use the same Wire/SocketChannels as the
// production bridge through a real OpenSSH stdio tunnel.
function sshPeer(socket) {
  const wire = new Wire(socket, socket);
  const channels = new SocketChannels(wire);
  wire.once('closed', () => socket.destroy());
  wire.on('message', frame => {
    if (frame.type === 'open') channels.accept(frame.id, 23002, '', host, undefined, !!frame.appBinary);
    if (frame.type === 'ping') wire.send({ type: 'pong', id: frame.id, ready: true, instance: 'fixture' });
    if (frame.type === 'probe') wire.send({ type: 'probed', id: frame.id, available: true });
  });
  wire.send({ type: 'hello', version, instance: 'fixture', ready: true, agentForwarding: false, appViewerAccess: access, appBinary: true });
}

function ssh(signal) {
  const child = spawn('ssh', ['-F', '/dev/null', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'IdentitiesOnly=yes', '-o', 'UserKnownHostsFile=/run/connect-test/known_hosts',
    '-i', '/run/connect-test/client', '-p', '22001', '-W', '127.0.0.1:23001', 'root@127.0.0.1'],
  { stdio: ['pipe', 'pipe', 'inherit'] });
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  child.once('error', () => stream.destroy());
  stream.on('error', () => child.kill());
  stream.once('close', () => child.kill());
  return openDesktop(stream, signal);
}

// Connect uses two WSS legs through a byte relay. The viewer faces the same
// shaped path as SSH and the host is next to the relay.
async function relayEndpoint(port) {
  const listener = https({ key: relay.key, cert: relay.cert });
  const endpoint = new WebSocketServer({ server: listener, perMessageDeflate: false });
  await listen(listener, port);
  return endpoint;
}

async function connectLink(endpoints, signal) {
  const accepted = Promise.all(endpoints.map(endpoint => once(endpoint, 'connection', { signal })));
  const links = endpoints.map(endpoint => {
    const socket = new WebSocket('wss://127.0.0.1:' + endpoint.address().port, {
      perMessageDeflate: false, ca: relay.cert,
      checkServerIdentity: (_, cert) => fingerprint(cert.raw) === relay.id ? undefined : new Error('Bad test relay'),
    });
    const stream = createWebSocketStream(socket);
    stream.on('error', () => socket.terminate());
    return stream;
  });
  void accepted.then(([[first], [second]]) => {
    const a = createWebSocketStream(first), b = createWebSocketStream(second);
    for (const stream of [a, b]) {
      stream.on('error', () => { first.terminate(); second.terminate(); });
      stream.once('close', () => { first.terminate(); second.terminate(); });
    }
    a.pipe(b).pipe(a);
  }, () => links.forEach(stream => stream.destroy()));
  const [client, peer] = await Promise.all([
    authenticate(links[0], false, viewer, server.id, signal),
    authenticate(links[1], true, server, viewer.id, signal),
  ]);
  serveDesktop(peer, backend);
  return openDesktop(client, signal);
}

function stats(samples) {
  samples.sort((a, b) => a - b);
  const percentile = percent => samples[Math.ceil(samples.length * percent / 100) - 1];
  return { n: samples.length, p50: percentile(50), p95: percentile(95), max: percentile(100) };
}
const elapsed = start => Math.round(performance.now() - start);
async function until(predicate) {
  const limit = performance.now() + 60_000;
  while (!predicate()) {
    if (performance.now() > limit) throw new Error('Recovery timed out');
    await delay(10);
  }
}

async function exercise(name, open, service) {
  await qdisc(...profile);
  const connection = new RemoteConnection({
    root: '', helper: '', host: { host, name, id: name, ...(name === 'connect' ? { connect: { online: true } } : {}) },
    release: async () => ({ version }), changed: () => undefined,
    connect: async ({ signal, progress }) => {
      progress('runtime');
      try { return await open(signal); }
      catch (error) { console.error(name, error.message); throw error; }
    },
  });
  const read = async (path = '/small') => {
    const start = performance.now();
    const res = await fetch(connection.backendUrl() + path, { headers: connection.backendHeaders(), signal: AbortSignal.timeout(60000) });
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, path === '/bulk' ? bulk.length : 2);
    return elapsed(start);
  };
  const results = { name };
  try {
    const initial = await counters();
    let start = performance.now();
    connection.acquire(1, true);
    await until(() => connection.backendUrl());
    await read();
    results.firstReadMs = elapsed(start);
    const idle = [];
    for (let i = 0; i < 40; i++) idle.push(await read());
    results.idleMs = stats(idle);
    const busy = [];
    let done = false;
    const transfer = read('/bulk').finally(() => { done = true; });
    await Promise.all(Array.from({ length: 4 }, async () => {
      do { busy.push(await read()); } while (!done);
    }));
    results.bulkMs = await transfer;
    results.busyMs = stats(busy);
    const final = await counters();
    results.netem = { profile, bytes: final.bytes - initial.bytes, packets: final.packets - initial.packets, drops: final.drops - initial.drops };
    const before = connection.snapshot().generation;
    await qdisc('loss', '100%');
    const interrupted = read();
    await delay(1500);
    await qdisc(...profile);
    results.briefOutageReadMs = await interrupted;
    assert.equal(connection.snapshot().generation, before);
    // Drop a transport after the server saw the mutation but before a reply.
    let mutations = 0;
    const drop = req => {
      if (req.method !== 'POST') return;
      mutations++;
      void connection.currentTransport().close();
    };
    service.on('request', drop);
    start = performance.now();
    await assert.rejects(fetch(connection.backendUrl() + '/mutate', { method: 'POST', body: 'once', headers: connection.backendHeaders(), signal: AbortSignal.timeout(15000) }));
    await until(() => connection.snapshot().generation > before && connection.backendUrl());
    await read();
    results.restartMs = elapsed(start);
    assert.equal(mutations, 1);
    results.mutations = mutations;
    service.off('request', drop);
    console.log(JSON.stringify(results));
    const generation = connection.snapshot().generation;
    await qdisc('loss', '100%');
    await delay(18_000);
    await qdisc(...roaming);
    start = performance.now();
    connection.networkChanged();
    await until(() => connection.backendUrl());
    await read();
    results.afterLongOutageMs = elapsed(start);
    results.reconnected = connection.snapshot().generation > generation;
    const high = [];
    for (let i = 0; i < 24; i++) high.push(await read());
    results.roamingMs = stats(high);
    results.roaming = roaming;
    console.log(JSON.stringify(results));
  } finally { await connection.dispose(); }
}

async function main() {
  assert.equal(process.pid, 1, 'Use connect-network.sh inside a private namespace');
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
  const service = http((req, res) => {
    if (req.url === '/mutate') return;
    res.end(req.url === '/api/info' ? JSON.stringify({ backendSha: version }) : req.url === '/bulk' ? bulk : 'ok');
  });
  await listen(service, 23002);
  await listen(tcp(sshPeer), 23001);
  const endpoints = await Promise.all([relayEndpoint(22002), relayEndpoint(23003)]);
  if (!process.env.CONNECT_ONLY) await exercise('ssh', ssh, service);
  await exercise('connect', signal => connectLink(endpoints, signal), service);
}
// PID 1 owns the isolated network, disposable sshd, sockets and mounts.
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
