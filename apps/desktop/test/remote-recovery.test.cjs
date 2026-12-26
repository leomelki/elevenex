const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { RemoteConnection } = require('../dist/remote/connection');
const { RemoteSettingsStore, emptyWindow, emptyContext } = require('../dist/remote/store');
const { backendRelease } = require('../dist/backend/release');
const { failure } = require('../dist/remote/failure');
const { queryDaemon, publishDaemon, verifyHealthRequest, healthResponseProof } = require('../dist/remote/runtime-control');
const { RemoteArchiveCache } = require('../dist/remote/archives');
const { getEventListeners } = require('node:events');
const { ForwardedAgentProxy } = require('../dist/remote/agent-proxy');
const { RemoteManager } = require('../dist/remote/manager');
const { WaitingWritingStore } = require('../dist/remote/waiting-writing-store');
const { createServer: createSocketServer, connect: connectSocket } = require('node:net');
const version = 'a'.repeat(40);
const release = backendRelease({ version, tag: `runtime-${version}` }, process.platform, process.arch);
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) { if (check()) return; await delay(10); }
  assert.fail('Recovery condition did not become true');
}

test('transport loss reports recovery, wake and Retry now bypass backoff, and daemon changes advance generation', async t => {
  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const events = []; let attempts = 0; let active = 0; let maximumActive = 0;
  let lose; let instance = 'original-daemon';
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
    changed: () => events.push(connection.snapshot()), healthInterval: 60000, backoff: 30000, random: () => 0.5,
    connect: async options => {
      attempts++;
      if (attempts === 2) throw failure('authentication', 'unavailable', 'The network is still unavailable.', 'retry', true);
      active++; maximumActive = Math.max(maximumActive, active);
      const exit = deferred(); lose = exit.resolve;
      options.progress('runtime');
      return { instance, exited: exit.promise, health: async () => ({ ready: true, instance }),
        forward: async () => ({ port: server.address().port, reachable: true, authorization: null, close: async () => undefined }),
        close: async () => { active--; exit.resolve(); } };
    },
  });
  t.after(async () => { await connection.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  connection.acquire(1, true); await until(() => connection.snapshot().phase === 'ready');
  assert.equal(connection.snapshot().generation, 1);
  lose(); await until(() => connection.snapshot().retryAt !== null);
  const lost = connection.snapshot();
  assert.equal(lost.phase, 'recovering'); assert.equal(lost.application, 'unavailable');
  assert.equal(lost.failure.stage, 'transport'); assert.equal(lost.failure.action, 'retry');
  assert.equal(connection.backendUrl(), undefined); assert.equal(connection.currentTransport(), undefined);
  assert.ok(lost.retryAt > Date.now() + 20000);
  connection.networkChanged(); await until(() => attempts === 2 && connection.snapshot().retryAt !== null);
  assert.equal(connection.snapshot().failure.message, 'The network is still unavailable.');
  connection.retry(1); connection.retry(1); await until(() => connection.snapshot().phase === 'ready');
  assert.equal(attempts, 3); assert.equal(maximumActive, 1);
  assert.equal(connection.snapshot().generation, 2); assert.equal(connection.snapshot().instanceId, 'original-daemon');
  assert.equal(connection.snapshot().retryAt, null); assert.equal(connection.snapshot().failure, null);
  instance = 'replacement-daemon'; connection.networkChanged();
  await until(() => connection.snapshot().retryAt !== null);
  assert.equal(connection.snapshot().failure.stage, 'application');
  connection.retry(1); await until(() => connection.snapshot().phase === 'ready');
  assert.equal(connection.snapshot().generation, 3); assert.equal(connection.snapshot().instanceId, 'replacement-daemon');
  assert.ok(events.some(value => value.phase === 'recovering' && value.failure?.stage === 'transport'));
  await connection.release(1); const stopped = attempts; connection.networkChanged(); await delay(30);
  assert.equal(attempts, stopped); assert.equal(connection.snapshot().phase, 'disconnected');
});

test('delayed health keeps a transport that still delivers bytes, but a silent or prolonged delay reconnects', async t => {
  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const open = delayedHealthWindow => {
    const state = { stalled: false, delivering: false, connects: 0, closes: 0 };
    const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
      changed: () => undefined, healthInterval: 10, backoff: 60000, delayedHealthWindow,
      connect: async options => {
        state.connects++; const exit = deferred();
        options.progress('runtime');
        return { instance: 'runtime', exited: exit.promise,
          health: async () => { if (state.stalled && state.connects === 1) throw new Error('Health reply timed out'); return { ready: true, instance: 'runtime' }; },
          // Bulk frames queued ahead of the reply keep arriving after each check starts.
          receivedAt: () => state.delivering ? Date.now() + 1 : 0,
          forward: async () => ({ port: server.address().port, reachable: true, authorization: null, close: async () => undefined }),
          close: async () => { state.closes++; exit.resolve(); } };
      },
    });
    t.after(() => connection.dispose());
    connection.acquire(1, true);
    return { connection, state };
  };
  const busy = open(60000);
  await until(() => busy.connection.snapshot().phase === 'ready');
  busy.state.stalled = true; busy.state.delivering = true;
  await until(() => busy.connection.logs().some(entry => entry.code === 'delayed'));
  await delay(100);
  assert.equal(busy.state.closes, 0); assert.equal(busy.connection.snapshot().phase, 'ready'); assert.equal(busy.connection.snapshot().generation, 1);
  assert.equal(busy.connection.logs().filter(entry => entry.code === 'delayed').length, 1);
  busy.state.delivering = false;
  await until(() => busy.state.closes === 1);
  assert.equal(busy.connection.snapshot().failure.stage, 'application');

  const prolonged = open(50);
  await until(() => prolonged.connection.snapshot().phase === 'ready');
  prolonged.state.stalled = true; prolonged.state.delivering = true;
  await until(() => prolonged.state.closes === 1);
  assert.equal(prolonged.connection.snapshot().failure.stage, 'application');
});

test('a brief silence keeps the transport, while a longer one or a changed network reconnects', { timeout: 15000 }, async t => {
  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const open = async silentHealthWindow => {
    const state = { silent: false, closes: 0, missed: 0 }; const events = [];
    const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
      changed: () => events.push(connection.snapshot()), healthInterval: 10, healthTimeout: 200, backoff: 60000, silentHealthWindow,
      connect: async options => {
        const exit = deferred(); options.progress('runtime');
        return { instance: 'runtime', exited: exit.promise, receivedAt: () => 0,
          health: async signal => {
            if (!state.silent) return { ready: true, instance: 'runtime' };
            state.missed++;
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
          },
          forward: async () => ({ port: server.address().port, reachable: true, authorization: null, close: async () => undefined }),
          close: async () => { state.closes++; exit.resolve(); } };
      },
    });
    t.after(() => connection.dispose());
    connection.acquire(1, true); await until(() => connection.snapshot().phase === 'ready');
    return { connection, state, events };
  };
  const brief = await open(60000);
  brief.state.silent = true;
  await until(() => brief.state.missed >= 3);
  assert.equal(brief.connection.snapshot().phase, 'ready'); assert.equal(brief.connection.snapshot().transport, 'unresponsive');
  assert.ok(brief.connection.backendUrl(), 'the workspace keeps its connection during a stall');
  brief.state.silent = false;
  await until(() => brief.connection.snapshot().transport === 'healthy');
  assert.equal(brief.state.closes, 0); assert.equal(brief.connection.snapshot().generation, 1);
  assert.equal(brief.events.filter(status => status.transport === 'unresponsive').length, 1, 'a stall is published once');

  const lost = await open(300);
  lost.state.silent = true;
  await until(() => lost.state.closes === 1);
  assert.equal(lost.connection.snapshot().phase, 'recovering');

  // The same generous window no longer applies once the old address is gone.
  brief.state.silent = true; brief.connection.networkChanged();
  for (let waited = 0; waited < 8000 && brief.state.closes === 0; waited += 50) await delay(50);
  assert.equal(brief.state.closes, 1);
});

test('a background reconnect without SSH progress alternates with an independent connection', { timeout: 10000 }, async t => {
  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const attempts = []; let lose; let signingIn = false;
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
    changed: () => undefined, healthInterval: 60000, backoff: 1, connectStall: 100,
    connect: async options => {
      attempts.push(options.independent);
      if (signingIn) { options.authentication('key-accepted'); await delay(400, undefined, { signal: options.signal }); }
      else if (attempts.length > 1 && !options.independent) await delay(30000, undefined, { signal: options.signal });
      const exit = deferred(); lose = exit.resolve; options.progress('runtime');
      return { instance: 'runtime', exited: exit.promise, health: async () => ({ ready: true, instance: 'runtime' }),
        forward: async () => ({ port: server.address().port, reachable: true, authorization: null, close: async () => undefined }), close: async () => exit.resolve() };
    },
  });
  t.after(async () => { await connection.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  connection.acquire(1, true); await until(() => connection.snapshot().generation === 1);
  lose(); await until(() => connection.snapshot().generation === 2);
  assert.deepEqual(attempts, [false, false, true]);
  signingIn = true; lose(); await until(() => connection.snapshot().generation === 3);
  assert.deepEqual(attempts, [false, false, true, false], 'a sign-in waiting on a person is not cut short');
});

test('transport exit cancels a pending health check and enters transport recovery', async t => {
  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const exit = deferred(), checking = deferred();
  let checks = 0;
  const connection = new RemoteConnection({
    root: '', helper: '', host: { id: 'dev', name: 'Dev', host: 'dev' }, release: async () => release,
    changed: () => undefined, healthInterval: 5, backoff: 60_000,
    connect: async () => ({
      instance: 'runtime', exited: exit.promise,
      forward: async () => ({ port: server.address().port, close: async () => undefined }),
      close: async () => exit.resolve(),
      health: async signal => {
        if (++checks === 1) return { ready: true, instance: 'runtime' };
        checking.resolve(signal);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    }),
  });
  t.after(async () => { await connection.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  connection.acquire(1, true);
  const probe = await checking.promise;
  exit.resolve();
  await until(() => connection.snapshot().retryAt !== null);
  assert.equal(probe.aborted, true);
  assert.equal(connection.snapshot().failure.stage, 'transport');
});

test('Retry now during background authentication promotes exactly one interactive attempt', async t => {
  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const firstAttempt = deferred(); const prompts = []; const attempts = [];
  let active = 0; let maximumActive = 0;
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
    changed: () => undefined, healthInterval: 10000,
    connect: async options => {
      active++; maximumActive = Math.max(maximumActive, active); attempts.push(options.interactive);
      try {
        if (!options.interactive) { await firstAttempt.promise; throw failure('authentication', 'authentication', 'Unlock the key.', 'authenticate'); }
        const challenge = { id: 'challenge', kind: 'credential', prompt: 'Password:', expiresAt: Date.now() + 10000 };
        prompts.push(challenge); assert.equal(await options.ask(challenge, options.signal), 'fixture-password');
        const exit = deferred();
        return { instance: 'same-runtime', exited: exit.promise, health: async () => ({ ready: true, instance: 'same-runtime' }),
          forward: async () => ({ port: server.address().port, reachable: true, authorization: null, close: async () => undefined }), close: async () => exit.resolve() };
      } finally { active--; }
    },
  });
  t.after(async () => { await connection.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  connection.acquire(1, false); await until(() => attempts.length === 1);
  connection.retry(1); connection.retry(1); firstAttempt.resolve(); await until(() => connection.challengeFor(1) !== null);
  connection.answer(1, 'challenge', 'fixture-password'); await until(() => connection.snapshot().phase === 'ready');
  assert.deepEqual(attempts, [false, true]); assert.equal(prompts.length, 1); assert.equal(maximumActive, 1);
  await connection.dispose(); assert.throws(() => connection.acquire(2, true), /disposed/);
});

test('Retry now cancels stalled background authentication and waits for cleanup before prompting', { timeout: 5000 }, async t => {
  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const cleaning = deferred(); const cleaned = deferred(); const attempts = [];
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
    changed: () => undefined, healthInterval: 10000,
    connect: async options => {
      attempts.push(options.interactive);
      if (!options.interactive) {
        try { await delay(30000, undefined, { signal: options.signal }); }
        finally { cleaning.resolve(); await cleaned.promise; }
      }
      const exit = deferred();
      return { instance: 'runtime', exited: exit.promise, health: async () => ({ ready: true, instance: 'runtime' }),
        forward: async () => ({ port: server.address().port, reachable: true, authorization: null, close: async () => undefined }), close: async () => exit.resolve() };
    },
  });
  t.after(async () => { cleaned.resolve(); await connection.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  connection.acquire(1, false); await until(() => attempts.length === 1);
  connection.retry(1); connection.retry(1);
  await Promise.race([cleaning.promise, delay(500).then(() => assert.fail('Retry now waited for the background authentication timeout'))]);
  assert.deepEqual(attempts, [false], 'interactive authentication must wait for old process cleanup');
  cleaned.resolve(); await until(() => connection.snapshot().phase === 'ready');
  assert.deepEqual(attempts, [false, true]);
});

test('draft bursts retain one pending snapshot and persist the latest complete state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-draft-burst-')); t.after(() => rm(root, { recursive: true, force: true }));
  const store = new RemoteSettingsStore(join(root, 'settings.json')); const window = emptyWindow(); const settings = { hosts: [], windows: [window] }; const promises = [];
  for (let index = 0; index < 1000; index++) {
    window.contexts.local = { ...emptyContext(), draft: `${index}: ${'draft'.repeat(1000)}` }; promises.push(store.save(settings));
  }
  assert.equal(new Set(promises).size, 1, 'a typing burst must coalesce rather than queue 1000 snapshots'); await Promise.all(promises);
  assert.equal((await store.load()).windows[0].contexts.local.draft, window.contexts.local.draft);
});

test('account drafts coalesce separately and never turn into saved SSH hosts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-account-burst-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'settings.json');
  const store = new RemoteSettingsStore(file);
  const window = emptyWindow();
  const id = 'connect-' + 'b'.repeat(48);
  window.selection = { kind: 'remote', hostId: id };
  window.connect = true;
  const saves = Array.from({ length: 100 }, (_, index) => {
    window.contexts[id] = { ...emptyContext(), draft: String(index) };
    return store.save({ hosts: [], windows: [window] });
  });
  assert.equal(new Set(saves).size, 1);
  await Promise.all(saves);
  assert.equal((await readFile(file, 'utf8')).includes(id), false);
  const saved = (await store.load()).windows[0];
  assert.deepEqual(saved.selection, { kind: 'local' });
  assert.equal(saved.connect, false);
  assert.equal(saved.contexts[id].draft, '99');
});

test('saved host migration discards old forwarding toggles and retains SSH settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-forwarding-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'settings.json');
  const hosts = [false, true].map((forwardAgent, index) => ({ id: `host-${index}`, name: 'config-owned forwarding', host: 'dev-alias', configFile: '/chosen/config', forwardAgent }));
  await writeFile(path, JSON.stringify({ version: 1, hosts, windows: [] }));
  const store = new RemoteSettingsStore(path);
  const settings = await store.load();
  assert.deepEqual(settings.hosts, hosts.map(host => ({ id: host.id, name: host.name, host: host.host, configFile: host.configFile })));
  await store.save(settings);
  assert.equal((await readFile(path, 'utf8')).includes('forwardAgent'), false);
});

test('a layout saved by another desktop build resets that layout without hiding saved machines', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-foreign-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'settings.json');
  const host = { id: 'host-1', name: 'Build box', host: 'build-box' };
  const workspace = { panel: 'changes', panelOpen: true, wideReview: false, closed: false, focused: false, filter: null, projectCursor: null, taskCursor: null };
  const context = { ...emptyContext(), projectId: 4 };
  const window = { selection: { kind: 'remote', hostId: host.id }, connect: false, forwards: {}, contexts: {
    local: { ...context, workspace },
    [host.id]: { ...context, workspace: { ...workspace, panel: 'future-panel', addedLater: true } },
  } };
  await writeFile(path, JSON.stringify({ version: 1, hosts: [host], windows: [window] }));
  const settings = await new RemoteSettingsStore(path).load();
  assert.deepEqual(settings.hosts, [host]);
  assert.deepEqual(settings.windows[0].contexts, { local: { ...context, workspace }, [host.id]: context });
  // Domain identifiers are not layout; a damaged one still preserves the file for repair.
  window.contexts.local.projectId = 'four';
  await writeFile(path, JSON.stringify({ version: 1, hosts: [host], windows: [window] }));
  await assert.rejects(new RemoteSettingsStore(path).load(), /could not be read/);
});

test('daemon discovery uses an available TCP port and never discloses its token to a stale endpoint', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-control-proof-')); const token = 'b'.repeat(64); const instance = 'fixture-instance';
  const received = [];
  const stale = createServer((req, res) => { received.push(req.headers); res.end(JSON.stringify({ version, instance, ready: true })); });
  const real = createServer((req, res) => {
    const nonce = verifyHealthRequest(req, token); if (nonce === null) return res.writeHead(403).end();
    const body = JSON.stringify({ version, instance, ready: true }); res.setHeader('X-Elevenex-Proof', healthResponseProof(token, nonce, body)); res.end(body);
  });
  t.after(async () => { stale.closeAllConnections(); real.closeAllConnections(); await Promise.all([new Promise(resolve => stale.close(resolve)), new Promise(resolve => real.close(resolve))]); await rm(root, { recursive: true, force: true }); });
  await new Promise(resolve => stale.listen(0, '127.0.0.1', resolve)); await new Promise(resolve => real.listen(0, '127.0.0.1', resolve));
  await assert.rejects(queryDaemon(root, stale.address().port, token), /identity/);
  assert.equal(received[0].authorization, undefined); assert.equal(JSON.stringify(received).includes(token), false);
  await publishDaemon(root, real.address().port, instance);
  assert.deepEqual(await queryDaemon(root, stale.address().port, token), { version, instance, ready: true });
});

test('hosts share one archive preparation, and cancelling a window leaves other hosts running', async t => {
  const entered = deferred(); const finish = deferred(); let calls = 0; let workerSignal; let report;
  const archive = { path: 'verified.tar.gz', digest: 'c'.repeat(64), bytes: 12 };
  const cache = new RemoteArchiveCache('/unused', async (_root, _release, signal, progress) => { calls++; workerSignal = signal; report = progress; entered.resolve(); await finish.promise; return archive; });
  t.after(() => cache.dispose());
  const first = new AbortController(); const second = new AbortController(); const updates = [];
  const one = cache.prepare(release, first.signal, () => undefined); const cancelled = assert.rejects(one, /abort/i);
  const two = cache.prepare(release, second.signal, value => updates.push(value));
  await entered.promise; first.abort(); await cancelled; assert.equal(workerSignal.aborted, false);
  report({ receivedBytes: 6, totalBytes: 12 }); finish.resolve(); assert.deepEqual(await two, archive);
  assert.equal(calls, 1); assert.deepEqual(updates, [{ receivedBytes: 6, totalBytes: 12 }]);
  assert.equal(getEventListeners(first.signal, 'abort').length, 0); assert.equal(getEventListeners(second.signal, 'abort').length, 0);
});

test('archive work aborts after its last owner and a new owner can retry after cleanup', async t => {
  const entered = deferred(); let calls = 0;
  const cache = new RemoteArchiveCache('/unused', async (_root, _release, signal) => {
    calls++; if (calls === 1) { entered.resolve(); await delay(30000, undefined, { signal }); }
    return { path: 'complete', digest: 'd'.repeat(64), bytes: 1 };
  }); t.after(() => cache.dispose());
  const owner = new AbortController(); const first = cache.prepare(release, owner.signal, () => undefined); const cancelled = assert.rejects(first, /abort/i);
  await entered.promise; owner.abort();
  const second = cache.prepare(release, new AbortController().signal, () => undefined); await cancelled;
  assert.equal((await second).path, 'complete'); assert.equal(calls, 2);
  await cache.dispose(); await assert.rejects(cache.prepare(release, new AbortController().signal, () => undefined), /shutting down/);
});

test('a dead forwarded-agent lease falls back before consuming bytes and revocation affects only its lease', async t => {
  if (process.platform === 'win32') return t.skip('POSIX remote agent socket');
  const root = await mkdtemp('/tmp/ex-agent-proxy-'); let now = Date.now();
  const realPath = join(root, 'real.sock'); const proxyPath = join(root, 'proxy.sock');
  const clients = new Set(); const real = createSocketServer(socket => { clients.add(socket); socket.once('close', () => clients.delete(socket)); socket.pipe(socket); });
  await new Promise(resolve => real.listen(realPath, resolve)); const proxy = new ForwardedAgentProxy(proxyPath, () => now); await proxy.listen();
  t.after(async () => { await proxy.dispose(); for (const socket of clients) socket.destroy(); await new Promise(resolve => real.close(resolve)); await rm(root, { recursive: true, force: true }); });
  proxy.renew('working', realPath); now++; proxy.renew('dead', join(root, 'missing.sock'));
  const socket = connectSocket(proxyPath); socket.on('error', () => undefined);
  const reply = new Promise(resolve => socket.once('data', resolve)); socket.write('one-sign-request'); assert.equal(String(await reply), 'one-sign-request');
  proxy.renew('dead', null);
  const again = new Promise(resolve => socket.once('data', resolve)); socket.write('second-request'); assert.equal(String(await again), 'second-request');
  const closed = new Promise(resolve => socket.once('close', resolve)); proxy.renew('working', null); await closed;
});

test('a draft from an old environment is rejected without replacing the current input', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-context-scope-'));
  const manager = new RemoteManager({ root, settingsPath: join(root, 'settings.json'), helper: '', release: async () => release,
    connect: async () => { throw failure('authentication', 'authentication', 'Fixture key is locked.', 'authenticate'); } });
  t.after(async () => { await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  await manager.load(); manager.attach(1); const host = await manager.saveHost({ name: 'test', host: 'test' }, null);
  const remote = { kind: 'remote', hostId: host.id }; const local = { kind: 'local' };
  await manager.select(1, remote); await manager.saveContext(1, { ...emptyContext(), draft: 'remote input' }, remote);
  await manager.select(1, local); await manager.saveContext(1, { ...emptyContext(), draft: 'local input' }, local);
  await assert.rejects(manager.saveContext(1, { ...emptyContext(), draft: 'stale remote reply' }, remote), /stale context/);
  assert.equal(manager.snapshot(1).context.draft, 'local input'); await manager.select(1, remote); assert.equal(manager.snapshot(1).context.draft, 'remote input');
});

test('host progress and draft updates notify only windows in their scope', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-event-scope-')); const attempts = new Map();
  const manager = new RemoteManager({ root, settingsPath: join(root, 'settings.json'), helper: '', release: async () => release,
    connect: async options => { attempts.set(options.host.id, options); await delay(30000, undefined, { signal: options.signal }); throw new Error('Fixture connection unexpectedly completed'); } });
  t.after(async () => { await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  await manager.load(); manager.attach(1); manager.attach(2); manager.attach(3);
  const first = await manager.saveHost({ name: 'one', host: 'one' }, null);
  const second = await manager.saveHost({ name: 'two', host: 'two' }, null);
  await manager.select(1, { kind: 'remote', hostId: first.id });
  await manager.select(2, { kind: 'remote', hostId: second.id });
  await until(() => attempts.size === 2);
  const notified = []; const unsubscribe = manager.subscribe(windowId => notified.push(windowId)); t.after(unsubscribe);
  attempts.get(first.id).progress('download', { receivedBytes: 1, totalBytes: 2 });
  assert.deepEqual(notified, [1]); notified.length = 0;
  await manager.saveContext(3, { ...emptyContext(), draft: 'local input' }, { kind: 'local' });
  assert.deepEqual(notified, [3]);
});

test('transient recovery stops its clock, resumes on network change, and never wakes authentication failures', async t => {
  let now = 0, attempts = 0;
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'clock', name: 'clock', host: 'clock' },
    release: async () => release, changed: () => undefined, backoff: 1, retryWindow: 10, now: () => now,
    connect: async () => { attempts++; now += 11; throw failure('transport', 'unavailable', 'Offline', 'retry', true); },
  });
  t.after(() => connection.dispose()); connection.acquire(1, false);
  await until(() => connection.snapshot().retryStoppedAt !== undefined);
  assert.equal(connection.snapshot().phase, 'paused'); const stopped = attempts;
  await delay(20); assert.equal(attempts, stopped);
  connection.networkChanged(); await until(() => attempts > stopped);
  await until(() => connection.snapshot().phase === 'paused');
  await connection.release(1); const released = attempts; connection.networkChanged(); await delay(10); assert.equal(attempts, released);

  let signIns = 0;
  const auth = new RemoteConnection({ root: '', helper: '', host: { id: 'auth', name: 'auth', host: 'auth' }, release: async () => release,
    changed: () => undefined, connect: async () => { signIns++; throw failure('authentication', 'authentication', 'Needs you', 'authenticate'); } });
  t.after(() => auth.dispose()); auth.acquire(2, false); await until(() => auth.snapshot().phase === 'paused');
  auth.networkChanged(); await delay(20); assert.equal(signIns, 1); assert.equal(auth.snapshot().retryStoppedAt, undefined);
});

test('waiting writing survives relaunch in a private sidecar without changing legacy settings or storing SSH challenges', async t => {
  const { stat } = require('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'elevenex-waiting-writing-')), path = join(root, 'settings.json');
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { root, helper: '', settingsPath: path, release: async () => release };
  const manager = new RemoteManager(options); t.after(() => manager.dispose()); await manager.load(); manager.attach(1, null);
  const initial = manager.waitingRead(1, { kind: 'local' });
  const input = { chat: [{ id: 'local-writing', taskId: 1, sessionId: 2, action: { type: 'send', text: 'A saved waiting message', queue: false }, label: 'A saved waiting message', turnId: null, status: 'waiting' }], tasks: [] };
  await manager.waitingSave(1, { kind: 'local' }, initial.identity, input);
  // Windows reports 0o666 for every file; its privacy comes from the profile's ACL.
  if (process.platform !== 'win32') assert.equal((await stat(`${path}.waiting-writing.json`)).mode & 0o777, 0o600);
  const legacy = JSON.parse(await readFile(path, 'utf8')); assert.equal(legacy.windows[0].waiting, undefined);
  assert.equal((await new RemoteSettingsStore(path).load()).windows.length, 1);
  await assert.rejects(manager.waitingSave(1, { kind: 'local' }, 'old-configuration', input));
  await assert.rejects(manager.waitingSave(1, { kind: 'local' }, initial.identity, { chat: [{ ...input.chat[0], action: { type: 'credential', answer: 'must never persist' } }], tasks: [] }));
  await manager.dispose();
  const restored = new RemoteManager(options); t.after(() => restored.dispose()); await restored.load(); restored.attach(2, null); restored.attach(3, null);
  assert.equal(restored.waitingRead(2, { kind: 'local' }).chat[0].action.text, 'A saved waiting message');
  assert.equal(restored.waitingRead(3, { kind: 'local' }).chat.length, 0);
  const malformed = require('../dist/remote/waiting-writing').waitingWriting;
  assert.throws(() => malformed({ chat: Array(21).fill(input.chat[0]), tasks: [] }));
  assert.throws(() => malformed({ chat: input.chat, tasks: [], credential: 'forbidden' }));
  await restored.dispose();
});

function waitingFixture() {
  return {
    chat: [{ id: 'message', taskId: 1, sessionId: 2, action: { type: 'send', text: 'Only for the original server', queue: false }, label: 'Original message', turnId: null, status: 'waiting' }],
    tasks: [{ id: 'task', projectId: 1, planned: false, input: { repoId: 1, name: 'Task', branchName: 'task', mode: 'new', requestId: 'task' }, status: 'waiting' }],
    sessions: [{ id: 'session', taskId: 1, taskName: 'Task', status: 'waiting' }],
  };
}

test('legacy host edits retain writing for a rename and invalidate every window on a destination change', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-waiting-host-edit-')), path = join(root, 'settings.json');
  const manager = new RemoteManager({ root, helper: '', settingsPath: path, release: async () => release });
  t.after(async () => { await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  await manager.load(); const host = await manager.saveHost({ name: 'Original', host: 'server-a' }, null);
  const selection = { kind: 'remote', hostId: host.id };
  for (const id of [1, 2]) {
    manager.attach(id, selection);
    await manager.waitingSave(id, selection, manager.waitingRead(id, selection).identity, waitingFixture());
  }
  await manager.saveHost({ name: 'Renamed', host: 'server-a' }, host.id);
  assert.equal(manager.waitingRead(1, selection).chat[0].status, 'waiting');
  await manager.saveHost({ name: 'Replacement', host: 'server-b' }, host.id);
  for (const id of [1, 2]) assert.deepEqual(manager.waitingRead(id, selection).chat, []);
});

for (const changedDestination of [false, true]) test(`persisted writing verifies its destination after relaunch (changed: ${changedDestination})`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-waiting-binding-')), path = join(root, 'settings.json');
  const options = { root, helper: '', settingsPath: path, release: async () => release };
  const manager = new RemoteManager(options);
  const managers = [manager];
  t.after(async () => { await Promise.all(managers.map(manager => manager.dispose())); await rm(root, { recursive: true, force: true }); });
  await manager.load(); const host = await manager.saveHost({ name: 'Original', host: 'server-a' }, null);
  const selection = { kind: 'remote', hostId: host.id }; manager.attach(1, selection);
  const identity = manager.waitingRead(1, selection).identity;
  await manager.waitingSave(1, selection, identity, waitingFixture()); await manager.dispose();
  const disk = JSON.parse(await readFile(`${path}.waiting-writing.json`, 'utf8'));
  assert.equal(disk.version, 2); assert.equal(disk.windows[0][host.id].identity, identity);
  if (changedDestination) {
    // Simulate a crash after host settings were committed, before old writing
    // could be removed. The sidecar still carries the original binding.
    const settings = new RemoteSettingsStore(path), saved = await settings.load();
    saved.hosts[0].host = 'server-b'; await settings.save(saved);
  }
  const restored = new RemoteManager(options); managers.push(restored); await restored.load(); restored.attach(2, selection);
  const writing = restored.waitingRead(2, selection);
  assert.equal(writing.chat[0].action.text, waitingFixture().chat[0].action.text);
  for (const item of [...writing.chat, ...writing.tasks, ...writing.sessions]) {
    assert.equal(item.status, changedDestination ? 'unknown' : 'waiting');
    if (changedDestination) assert.match(item.error, /destination could not be verified/);
  }
  if (changedDestination) await assert.rejects(restored.waitingSave(2, selection, identity, waitingFixture()), /machine changed/);
  await restored.dispose();
});

test('version-1 remote writing requires inspection while local writing remains dispatchable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-waiting-migration-')), path = join(root, 'settings.json');
  const options = { root, helper: '', settingsPath: path, release: async () => release };
  const manager = new RemoteManager(options); await manager.load();
  const host = await manager.saveHost({ name: 'Original', host: 'server-a' }, null); manager.attach(1, null); await manager.dispose();
  await writeFile(`${path}.waiting-writing.json`, JSON.stringify({ version: 1, windows: [{ local: waitingFixture(), [host.id]: waitingFixture() }] }));
  const restored = new RemoteManager(options);
  t.after(async () => { await restored.dispose(); await rm(root, { recursive: true, force: true }); });
  await restored.load(); restored.attach(2, null);
  assert.equal(restored.waitingRead(2, { kind: 'local' }).chat[0].status, 'waiting');
  const selection = { kind: 'remote', hostId: host.id };
  await restored.detach(2); restored.attach(3, selection);
  const writing = restored.waitingRead(3, selection);
  for (const item of [...writing.chat, ...writing.tasks, ...writing.sessions]) assert.equal(item.status, 'unknown');
});

test('malformed persisted destination bindings fail closed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-waiting-invalid-')), path = join(root, 'waiting.json');
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const identity of [undefined, 'short', 'x'.repeat(64)]) {
    await writeFile(path, JSON.stringify({ version: 2, windows: [{ local: { identity, writing: waitingFixture() } }] }));
    await assert.rejects(new WaitingWritingStore(path).load([]), /could not be read/);
  }
});

test('chat drafts survive immediate shutdown, move on creation, and isolate windows and conversations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-chat-drafts-')), settingsPath = join(root, 'settings.json');
  const options = { root, helper: '', settingsPath, release: async () => release };
  const first = new RemoteManager(options), second = new RemoteManager(options);
  t.after(async () => { await Promise.all([first.dispose(), second.dispose()]); await rm(root, { recursive: true, force: true }); });
  await first.load();
  first.attach(1, null); first.attach(2, null);
  const environment = { kind: 'local' }, target = { taskId: 11, sessionId: 22 };
  const other = { taskId: 12, sessionId: 22 }, creation = { taskId: 11, sessionId: null };
  const pendingTarget = { taskId: 11, sessionId: 24 };
  const pending = { text: '', pending: { id: '12345678-1234-4234-8234-123456789abc', text: '' } };
  const retainedTarget = { taskId: 11, sessionId: 25 };
  const retained = { text: '', retained: [{ id: null, text: 'An older interrupted draft' }, { ...pending.pending, rejected: true }] };
  const { identity } = first.waitingRead(1, environment);
  const draft = { text: '  Write in café\n\t👩🏽‍💻  ' };
  const save = (windowId, target, draft, options) => first.chatDraftSave(windowId, environment, identity, { target, draft, ...options });
  const writes = [
    save(1, target, { text: 'Remove this older draft' }),
    save(1, target, { text: '' }),
    save(1, other, { text: 'Another task' }),
    save(1, pendingTarget, pending),
    save(1, retainedTarget, retained),
    save(1, creation, draft),
    save(1, { ...target, sessionId: 23 }, draft, { fromCreation: true }),
    save(2, target, { text: 'The other window', checkDelivery: true }),
  ];
  await Promise.all([...writes, first.dispose()]);
  await second.load();
  second.attach(3, null); second.attach(4, null);
  const read = async (windowId, target) => (await second.chatDraftRead(windowId, environment, target)).draft;
  assert.deepEqual(await read(3, target), { text: '' });
  assert.deepEqual(await read(3, creation), { text: '' });
  assert.deepEqual(await read(3, { ...target, sessionId: 23 }), draft);
  assert.deepEqual(await read(3, other), { text: 'Another task' });
  assert.deepEqual(await read(3, pendingTarget), pending, 'A files-only submission keeps its receipt identity across relaunch');
  assert.deepEqual(await read(3, retainedTarget), retained);
  assert.deepEqual(await read(4, target), { text: 'The other window', checkDelivery: true });
  assert.deepEqual(await read(4, other), { text: '' });
});

test('chat draft access checks machine configuration, target and text at runtime', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-chat-draft-bindings-')), settingsPath = join(root, 'settings.json');
  const options = { root, helper: '', settingsPath, release: async () => release };
  const first = new RemoteManager(options), second = new RemoteManager(options);
  t.after(async () => { await Promise.all([first.dispose(), second.dispose()]); await rm(root, { recursive: true, force: true }); });
  await first.load();
  const host = await first.saveHost({ name: 'Dev', host: 'before' }, null);
  const environment = { kind: 'remote', hostId: host.id }, target = { taskId: 1, sessionId: 2 };
  first.attach(1, environment);
  const { identity } = await first.chatDraftRead(1, environment, target);
  const edit = { target, draft: { text: 'Private to this destination' } };
  await assert.rejects(first.chatDraftRead(1, { kind: 'local' }, target), /machine changed/);
  await assert.rejects(first.chatDraftRead(1, environment, { ...target, taskId: 0 }), /draft target/);
  await assert.rejects(first.chatDraftSave(1, environment, identity, { ...edit, draft: { text: 'a'.repeat(256001) } }), /size limit/);
  await assert.rejects(first.chatDraftSave(1, environment, identity, { ...edit, action: { type: 'send' } }), /Invalid/);
  await first.chatDraftSave(1, environment, identity, edit);
  await first.dispose();

  const settings = new RemoteSettingsStore(settingsPath), saved = await settings.load();
  saved.hosts[0].host = 'after';
  await settings.save(saved);
  await second.load();
  second.attach(2, environment);
  assert.deepEqual((await second.chatDraftRead(2, environment, target)).draft, { text: '' });
  await assert.rejects(second.chatDraftSave(2, environment, identity, edit), /machine changed/);
  const reading = second.chatDraftRead(2, environment, target);
  await Promise.all([assert.rejects(reading, /Window is no longer available/), second.detach(2)]);
});

test('a damaged chat draft file cannot erase saved data or block the existing journal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-chat-drafts-damaged-')), settingsPath = join(root, 'settings.json');
  const path = `${settingsPath}.chat-drafts.json`;
  const manager = new RemoteManager({ root, helper: '', settingsPath, release: async () => release });
  t.after(async () => { await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  const damaged = '{"version":2}';
  await manager.load();
  manager.attach(1, null);
  // Home has not read conversations. The first draft operation must discover
  // and preserve even a sidecar that appeared after application startup.
  await writeFile(path, damaged);
  const environment = { kind: 'local' }, target = { taskId: 1, sessionId: 2 };
  const { identity } = manager.waitingRead(1, environment);
  await assert.rejects(manager.chatDraftRead(1, environment, target), /could not be read/);
  await assert.rejects(manager.chatDraftSave(1, environment, identity, { target, draft: { text: 'Replacement' } }), /could not be read/);
  await manager.dispose();
  assert.equal(await readFile(path, 'utf8'), damaged);
});

test('a sign-in stalled after key acceptance pauses once instead of raising unseen prompts', { timeout: 10000 }, async t => {
  const attempts = []; const events = [];
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
    changed: () => events.push(connection.snapshot()), backoff: 1, authenticationTimeout: 4000,
    connect: async options => {
      attempts.push(options.interactive);
      options.authentication('authenticating'); options.authentication('key-accepted');
      await delay(30000, undefined, { signal: options.signal });
    },
  });
  t.after(() => connection.dispose());
  connection.acquire(1, false);
  await until(() => connection.snapshot().slowSignIn === true);
  assert.equal(connection.snapshot().stage, 'authentication');
  await until(() => connection.snapshot().phase === 'paused');
  const paused = connection.snapshot();
  assert.equal(paused.failure.code, 'authentication'); assert.equal(paused.failure.transient, false);
  assert.match(paused.failure.message, /didn’t finish.*If your SSH agent/); assert.equal(paused.slowSignIn, undefined);
  await delay(100);
  assert.deepEqual(attempts, [false], 'a background stall after key acceptance must not start another prompt');
  assert.equal(events.some(status => status.phase === 'recovering'), false);
  assert.equal(events.filter(status => status.slowSignIn).length, 1, 'the notice is published once');
});

test('a declined confirmation keeps the sign-in explanation, and brief signing stays silent', { timeout: 15000 }, async t => {
  const events = []; let attempts = 0;
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
    changed: () => events.push(connection.snapshot()),
    connect: async options => {
      attempts++;
      options.authentication('key-accepted'); await delay(attempts === 1 ? 10 : 3300); options.authentication('authenticating');
      throw failure('authentication', 'authentication', 'SSH authentication requires attention.', 'authenticate');
    },
  });
  t.after(() => connection.dispose());
  connection.acquire(1, false);
  await until(() => connection.snapshot().phase === 'paused');
  assert.equal(connection.snapshot().failure.message, 'SSH authentication requires attention.', 'an immediate key failure keeps its own explanation');
  assert.equal(events.some(status => status.slowSignIn), false, 'ordinary signing shows no notice');
  connection.retry(1);
  await until(() => attempts === 2 && connection.snapshot().phase === 'paused');
  assert.ok(events.some(status => status.slowSignIn));
  assert.match(connection.snapshot().failure.message, /didn’t finish/);
});

test('a sign-in stalled before any key is accepted remains a retried network timeout', { timeout: 10000 }, async t => {
  let attempts = 0; const failures = [];
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
    changed: () => { const value = connection.snapshot().failure; if (value) failures.push(value); }, backoff: 1, authenticationTimeout: 50,
    connect: async options => { attempts++; options.authentication('authenticating'); await delay(30000, undefined, { signal: options.signal }); },
  });
  t.after(() => connection.dispose());
  connection.acquire(1, false);
  await until(() => attempts >= 2);
  assert.equal(failures[0].code, 'timeout');
  assert.equal(failures[0].transient, true);
});

test('a passphrase prompt shown in the app is neither a slow sign-in notice nor its failure', { timeout: 10000 }, async t => {
  const events = [];
  const connection = new RemoteConnection({ root: '', helper: '', host: { id: 'test', name: 'test', host: 'test' }, release: async () => release,
    changed: () => events.push(connection.snapshot()), authenticationTimeout: 4000,
    connect: async options => {
      options.authentication('key-accepted');
      await options.ask({ id: 'key', kind: 'credential', prompt: 'Enter passphrase:', expiresAt: Date.now() + 10000 }, options.signal);
      options.signal.throwIfAborted();
    },
  });
  t.after(() => connection.dispose());
  connection.acquire(1, true);
  await until(() => connection.snapshot().phase === 'paused' || connection.snapshot().phase === 'recovering');
  assert.equal(events.some(status => status.slowSignIn), false);
  assert.doesNotMatch(connection.snapshot().failure.message, /didn’t finish/);
});

test('a saved host starts with the shell it accepted last time and records a change', async t => {
  const { RemoteShellStore } = require('../dist/remote/remote-shell-store');
  const root = await mkdtemp(join(tmpdir(), 'ex-shells-')); t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'remote-settings.json.remote-shells.json');
  const host = { id: 'win', name: 'win', host: 'win-box', user: 'me' };
  const store = new RemoteShellStore(path); await store.load();
  assert.equal(store.get(host), undefined);
  await store.set(host, 'windows');
  const reloaded = new RemoteShellStore(path); await reloaded.load();
  assert.equal(reloaded.get(host), 'windows');
  assert.equal(reloaded.get({ ...host, host: 'other-box' }), undefined, 'editing the destination forgets the hint');
  await writeFile(path, '{broken'); const damaged = new RemoteShellStore(path); await damaged.load();
  assert.equal(damaged.get(host), undefined, 'a damaged file only costs the detection');

  const server = createServer((_req, res) => res.end(JSON.stringify({ backendSha: version })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const first = []; const detected = [];
  const connection = new RemoteConnection({ root: '', helper: '', host, release: async () => release, changed: () => undefined, healthInterval: 60000,
    remoteShell: 'windows', shellDetected: shell => detected.push(shell),
    connect: async options => {
      first.push(options.remoteShell);
      options.progress('runtime');
      // The host was reinstalled with Linux: the bootstrap fell back and reports posix.
      return { instance: 'daemon', remoteShell: 'posix', exited: new Promise(() => undefined), health: async () => ({ ready: true, instance: 'daemon' }),
        forward: async () => ({ port: server.address().port, reachable: true, authorization: null, close: async () => undefined }), close: async () => undefined };
    },
  });
  t.after(() => connection.dispose());
  connection.acquire(1, false);
  await until(() => connection.snapshot().phase === 'ready');
  assert.deepEqual(first, ['windows']); assert.deepEqual(detected, ['posix']);
});
