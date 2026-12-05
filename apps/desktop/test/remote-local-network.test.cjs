const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createServer: createSocketServer } = require('node:net');
const { tmpdir } = require('node:os');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { isLocalNetworkAddress, localNetworkBlocked, probeLocalNetwork, unreachableTarget, waitForLocalNetwork } = require('../dist/remote/local-network');
const { LocalNetworkBlocked, failure, sshFailure } = require('../dist/remote/failure');
const { connectRemote } = require('../dist/remote/bootstrap');
const { RemoteConnection } = require('../dist/remote/connection');
const { backendRelease } = require('../dist/backend/release');

const version = 'b'.repeat(40);
const release = backendRelease({ version, tag: `runtime-${version}` }, process.platform, process.arch);
const lan = { en0: [{ address: '10.20.30.40', netmask: '255.255.255.0', family: 'IPv4', internal: false },
  { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
  { address: '2001:db8:1:2::5', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false }],
  utun4: [{ address: '100.101.102.103', netmask: '255.255.255.255', family: 'IPv4', internal: false }] };
const darwin = { platform: 'darwin', interfaces: () => lan };
async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) { if (check()) return; await delay(10); }
  assert.fail('Condition did not become true');
}

test('reads the unreachable destination from OpenSSH and nc output', () => {
  assert.deepEqual(unreachableTarget('ssh: connect to host 192.168.0.10 port 22: No route to host\r\n'), { host: '192.168.0.10', port: 22 });
  assert.deepEqual(unreachableTarget('nc: connectx to nas.lan port 2222 (tcp) failed: No route to host'), { host: 'nas.lan', port: 2222 });
  assert.deepEqual(unreachableTarget('kex_exchange_identification: Connection closed by remote host\nssh: connect to host fe80::1%en0 port 22: No route to host'), { host: 'fe80::1%en0', port: 22 });
  for (const stderr of ['ssh: connect to host 192.168.0.10 port 22: Connection refused', 'ssh: connect to host 192.168.0.10 port 22: Operation timed out', 'Permission denied (publickey).', 'ssh: connect to host x port 99999: No route to host']) {
    assert.equal(unreachableTarget(stderr), undefined, stderr);
  }
});

test('recognizes private, link-local, unique-local and on-link addresses only', () => {
  for (const address of ['192.168.0.10', '10.0.0.1', '172.16.0.1', '172.31.255.254', '169.254.10.10', 'fe80::abcd:1', 'fd12:3456::1', '::ffff:192.168.1.5', '2001:db8:1:2::99']) {
    assert.equal(isLocalNetworkAddress(address, lan), true, address);
  }
  // Public addresses, CGNAT/VPN peers behind a host route, and loopback are not Local Network privacy targets.
  for (const address of ['203.0.113.10', '8.8.8.8', '172.32.0.1', '100.101.102.200', '127.0.0.1', '::1', '2001:db8:9::1', 'not-an-ip']) {
    assert.equal(isLocalNetworkAddress(address, lan), false, address);
  }
});

test('attributes "No route to host" to Local Network privacy only on macOS and only for local addresses', async () => {
  const stderr = host => `ssh: connect to host ${host} port 22: No route to host\n`;
  assert.deepEqual(await localNetworkBlocked(stderr('192.168.0.10'), darwin), { host: '192.168.0.10', port: 22 });
  assert.equal(await localNetworkBlocked(stderr('192.168.0.10'), { ...darwin, platform: 'linux' }), undefined);
  assert.equal(await localNetworkBlocked(stderr('203.0.113.10'), darwin), undefined);
  assert.equal(await localNetworkBlocked('ssh: connect to host 192.168.0.10 port 22: Connection refused', darwin), undefined);
  // A configured HostName is resolved once; a slow or failing resolver cannot hold up classification.
  assert.deepEqual(await localNetworkBlocked(stderr('nas.lan'), { ...darwin, resolve: async () => ['8.8.8.8', '10.20.30.9'] }), { host: 'nas.lan', port: 22 });
  assert.equal(await localNetworkBlocked(stderr('far.example'), { ...darwin, resolve: async () => ['8.8.8.8'] }), undefined);
  assert.equal(await localNetworkBlocked(stderr('broken.lan'), { ...darwin, resolve: async () => { throw new Error('ENOTFOUND'); } }), undefined);
  const started = Date.now();
  assert.equal(await localNetworkBlocked(stderr('hang.lan'), { ...darwin, resolve: () => new Promise(() => undefined) }), undefined);
  assert.ok(Date.now() - started < 4000);
});

test('ordinary network failures explain themselves and keep retrying', () => {
  const refused = sshFailure('ssh: connect to host 10.0.0.2 port 22: Connection refused', 'authentication').failure;
  assert.match(refused.message, /refused the SSH connection/); assert.equal(refused.transient, true);
  for (const stderr of ['ssh: connect to host h port 22: No route to host', 'ssh: connect to host h port 22: Operation timed out', 'ssh: connect to host h port 22: Network is unreachable']) {
    const problem = sshFailure(stderr, 'authentication').failure;
    assert.match(problem.message, /can’t reach the server/, stderr); assert.equal(problem.transient, true, stderr);
  }
  const blocked = new LocalNetworkBlocked({ host: '192.168.0.10', port: 22 }, 'authentication');
  assert.equal(blocked.failure.action, 'allow-local-network'); assert.equal(blocked.failure.transient, false);
  assert.doesNotMatch(blocked.failure.message, /192\.168/, 'the address stays in main');
});

test('the probe treats a connection or refusal as reachable', async t => {
  const server = createSocketServer(socket => socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(await probeLocalNetwork({ host: '127.0.0.1', port }, new AbortController().signal), true);
  await new Promise(resolve => server.close(resolve));
  assert.equal(await probeLocalNetwork({ host: '127.0.0.1', port }, new AbortController().signal), true, 'ECONNREFUSED proves the packet left');
  const cancelled = new AbortController(); cancelled.abort();
  assert.equal(await probeLocalNetwork({ host: '127.0.0.1', port }, cancelled.signal), false);
});

test('waiting for access polls until the probe succeeds and stops on cancellation', async () => {
  let probes = 0;
  const target = { host: '192.168.0.10', port: 22 };
  // Each poll waits two seconds before probing, so this resolves on the second probe after about four.
  const waiting = waitForLocalNetwork(target, AbortSignal.timeout(10000), async (seen) => { assert.deepEqual(seen, target); return ++probes === 2; });
  await waiting; assert.equal(probes, 2);
  const cancelled = new AbortController();
  const never = waitForLocalNetwork(target, cancelled.signal, async () => false);
  cancelled.abort(new Error('closed'));
  await assert.rejects(never, { name: 'AbortError' });
});

test('bootstrap reports a macOS Local Network block instead of an outage', async () => {
  const seen = [];
  const error = await connectRemote({ host: { id: 'lan', name: 'LAN', host: '192.168.0.10' }, root: tmpdir(), helper: '', interactive: true,
    signal: AbortSignal.timeout(3000), ask: async () => null, progress() {}, release,
    localNetworkBlocked: async stderr => { seen.push(stderr); return { host: '192.168.0.10', port: 22 }; },
    spawn: async () => {
      const child = { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: 255 };
      return { child, exited: Promise.resolve(), diagnostics: () => 'ssh: connect to host 192.168.0.10 port 22: No route to host\n',
        stop: async () => { child.stdin.destroy(); child.stdout.destroy(); } };
    },
  }).then(() => assert.fail('connected'), error => error);
  assert.ok(error instanceof LocalNetworkBlocked); assert.deepEqual(error.target, { host: '192.168.0.10', port: 22 });
  assert.equal(seen.length, 1, 'a transport failure does not fall back to the other remote shell');
});

test('a blocked connection pauses for the person, then resumes by itself once access is allowed', async t => {
  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let attempts = 0; let allow; const waits = [];
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'lan', name: 'lan', host: '192.168.0.10' }, release: async () => release,
    changed: () => undefined, healthInterval: 60000, backoff: 60000,
    localNetwork: (target, signal) => new Promise((resolve, reject) => { waits.push(target); allow = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }),
    connect: async options => {
      if (++attempts === 1) throw new LocalNetworkBlocked({ host: '192.168.0.10', port: 22 }, 'authentication');
      options.progress('runtime');
      return { instance: 'daemon', exited: new Promise(() => undefined), health: async () => ({ ready: true, instance: 'daemon' }),
        forward: async () => ({ port: server.address().port, reachable: true, authorization: null, close: async () => undefined }), close: async () => undefined };
    },
  });
  t.after(async () => { await connection.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  connection.acquire(1, false);
  await until(() => waits.length === 1);
  const paused = connection.snapshot();
  assert.equal(paused.phase, 'paused'); assert.equal(paused.failure.action, 'allow-local-network'); assert.equal(paused.retryAt, null);
  assert.deepEqual(waits[0], { host: '192.168.0.10', port: 22 });
  assert.ok(!connection.logs().some(entry => entry.message.includes('192.168')), 'diagnostics omit the address');
  allow();
  await until(() => connection.snapshot().phase === 'ready');
  assert.equal(attempts, 2);
});

test('Try again while blocked retries at once', async t => {
  let attempts = 0;
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'lan', name: 'lan', host: 'lan' }, release: async () => release,
    changed: () => undefined, backoff: 60000,
    localNetwork: (_target, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    connect: async () => { attempts++; throw attempts === 1 ? new LocalNetworkBlocked({ host: '10.0.0.2', port: 22 }, 'authentication') : failure('authentication', 'authentication', 'Denied.', 'authenticate'); },
  });
  t.after(() => connection.dispose());
  connection.acquire(1, false);
  await until(() => connection.snapshot().failure?.action === 'allow-local-network');
  connection.retry(1);
  await until(() => connection.snapshot().failure?.action === 'authenticate');
  assert.equal(attempts, 2); assert.equal(connection.snapshot().phase, 'paused');
});
