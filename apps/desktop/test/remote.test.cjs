const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer: tcpServer } = require('node:net');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { RemoteManager } = require('../dist/remote/manager');
const { failure, sshFailure } = require('../dist/remote/failure');
const { createAskpass } = require('../dist/remote/askpass');
const { spawnSsh } = require('../dist/remote/ssh');
const validate = require('../dist/remote/validation');

const version = 'a'.repeat(40);
const host = { name: 'Development', host: 'dev-alias' };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function until(work, predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = work(); if (predicate(value)) return value; await delay(10); }
  assert.fail('Remote condition did not become true');
}
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
// Further managers of a test write their settings when they close, so they close before the folder goes.
const further = new WeakMap();
const closeWithFolder = (t, manager) => further.set(t, [...further.get(t) ?? [], manager]);
async function setup(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ex-remote-'));
  let starts = 0; let stops = 0; let health = true;
  const transports = [];
  const connector = async options => {
    starts++;
    options.progress('discovery'); options.progress('runtime');
    const exited = deferred();
    const transport = { version, exited: exited.promise,
      ping: async () => { if (!health) throw new Error('No answer'); },
      engine: async () => ({ port: 1, headers: { Authorization: 'Bearer fixture' }, close: async () => undefined }),
      forward: async (_remotePort, localPort) => {
        const listener = tcpServer(socket => socket.end());
        const bound = await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(localPort, '127.0.0.1', () => resolve(listener.address().port)); });
        return { port: bound, reachable: true, close: async () => new Promise(resolve => listener.close(resolve)) };
      },
      close: async () => { stops++; exited.resolve(); },
    };
    transports.push(transport); return transport;
  };
  const options = { settingsPath: join(root, 'settings.json'), helper: '',
    connect: connector, healthInterval: 20, backoff: 5, random: () => 0.5, ...overrides };
  const manager = new RemoteManager(options); await manager.load(); manager.attach(1); manager.attach(2);
  const savedHost = await manager.saveHost(host, null);
  const remote = { kind: 'remote', hostId: savedHost.id };
  t.after(async () => { for (const other of further.get(t) ?? []) await other.dispose(); await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  return { manager, remote, root, options, transports, starts: () => starts, stops: () => stops, setHealth: value => { health = value; } };
}
test('account presence keeps the window lease, removal invalidates access and never restores via SSH', async t => {
  const { manager, options, starts, root, remote } = await setup(t);
  const device = { id: 'a'.repeat(64), name: 'Peer', host: 'peer.invalid', connect: { online: true } };
  const selection = { kind: 'remote', hostId: device.id };
  options.connectDevice = options.connect;
  manager.updateDevices([device]);
  await manager.select(1, selection);
  await ready(manager);
  await manager.saveContext(1, { ...manager.snapshot(1).context, draft: 'in progress' }, selection);
  manager.updateDevices([{ ...device, connect: { online: false } }]);
  assert.equal(manager.snapshot(1).context.draft, 'in progress');
  assert.equal(starts(), 1);
  assert.ok(manager.backendAccess(1));
  await assert.rejects(manager.editMachineHost(1, host, device.id));
  const disk = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));
  assert.deepEqual(disk.hosts.map(host => host.id), [remote.hostId]);
  assert.equal(disk.windows[0].connect, false);
  manager.updateDevices([]);
  assert.equal(manager.backendAccess(1), null);
  await assert.rejects(manager.select(1, selection));
  assert.equal(starts(), 1);
  await manager.dispose();
  const restored = new RemoteManager(options);
  try {
    await restored.load();
    restored.attach(1);
    assert.deepEqual(restored.hosts().map(host => host.id), [remote.hostId]);
    restored.updateDevices([device]);
    await restored.select(1, selection);
    assert.equal(restored.snapshot(1).context.draft, 'in progress');
  } finally { await restored.dispose(); }
});

const ready = (manager, window = 1) => until(() => manager.snapshot(window), value => value.connection?.phase === 'ready');

test('only an explicit local selection starts the local engine', async t => {
  let localStarts = 0;
  const { manager, remote } = await setup(t, { startLocal: () => { localStarts++; } });
  assert.equal(localStarts, 0);
  await manager.select(1, remote);
  assert.equal(localStarts, 0);
  await manager.select(2, { kind: 'local' });
  assert.equal(localStarts, 1);
});

test('only the selected window can decide not to wait for others, and once', async t => {
  let updates = 0;
  const usage = { desktops: 1, agents: 2, terminals: 0, apps: 0 };
  const { manager, remote } = await setup(t, { connect: options => {
    options.progress('runtime');
    options.waiting(usage, () => { updates++; });
    return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
  } });
  await manager.select(1, remote);
  assert.deepEqual(await until(() => manager.snapshot(1).connection?.updateWaiting, Boolean), usage);
  assert.throws(() => manager.resolveUpdate(2, remote.hostId, 'update'));
  assert.throws(() => manager.resolveUpdate(1, 'different-host', 'update'));
  assert.throws(() => manager.resolveUpdate(1, remote.hostId, 'join'));
  assert.equal(updates, 0);
  manager.resolveUpdate(1, remote.hostId, 'update');
  assert.throws(() => manager.resolveUpdate(1, remote.hostId, 'update'));
  assert.equal(updates, 1);
});

test('joining a compatible engine is scoped to the waiting host and never forces a restart', async t => {
  const choices = [];
  const usage = { desktops: 1, agents: 0, terminals: 1, apps: 0 };
  const { manager, remote } = await setup(t, { connect: options => {
    options.progress('runtime');
    options.waiting(usage, () => choices.push('update'), () => choices.push('join'));
    return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
  } });
  await manager.select(1, remote);
  assert.deepEqual(await until(() => manager.snapshot(1).connection?.updateWaiting, Boolean), { ...usage, canJoin: true });
  assert.throws(() => manager.resolveUpdate(2, remote.hostId, 'join'));
  assert.throws(() => manager.resolveUpdate(1, 'different-host', 'join'));
  manager.resolveUpdate(1, remote.hostId, 'join');
  assert.throws(() => manager.resolveUpdate(1, remote.hostId, 'join'));
  assert.throws(() => manager.resolveUpdate(1, remote.hostId, 'update'));
  assert.deepEqual(choices, ['join']);
});

test('remote inputs reject shell syntax, extra properties, credentials and unsafe forwarding addresses', () => {
  for (const input of [ { ...host, host: '-oProxyCommand=evil' }, { ...host, host: 'x;id' }, { ...host, password: 'secret' }, { ...host, port: 0 }, { ...host, identityFile: '../key' }, { ...host, user: 'me$(id)' } ]) assert.throws(() => validate.hostInput(input));
  assert.deepEqual(validate.hostInput({ ...host, host: '::1' }), { ...host, host: '::1' });
  assert.throws(() => validate.forward({ remotePort: 8000, localPort: 3000, label: 'dev', bind: '0.0.0.0' }));
  assert.throws(() => validate.forward({ remotePort: 8000, localPort: 22, label: 'dev' }));
  assert.throws(() => validate.context({ projectId: null, taskId: null, sessionId: null, draft: 'x'.repeat(100001), cursor: null }));
  assert.equal(sshFailure('REMOTE HOST IDENTIFICATION HAS CHANGED', 'transport').failure.transient, false);
  assert.equal(sshFailure('Permission denied (publickey,password)', 'authentication').failure.action, 'authenticate');
  assert.throws(() => validate.hostInput({ ...host, forwardAgent: false }), /Invalid remote operation arguments/);
});

test('permanent SSH negotiation, account and configuration failures pause recovery', () => {
  for (const stderr of [
    'Unable to negotiate with 127.0.0.1 port 22: no matching key exchange method found. Their offer: obsolete',
    'Unable to negotiate with 127.0.0.1 port 22: no matching host key type found. Their offer: obsolete',
    'Unable to negotiate with 127.0.0.1 port 22: no matching cipher found. Their offer: obsolete',
    'Unable to negotiate with 127.0.0.1 port 22: no matching MAC found. Their offer: obsolete',
    'Bad server host key: Invalid key length',
  ]) {
    const problem = sshFailure(stderr, 'authentication').failure;
    assert.equal(problem.code, 'compatibility', stderr); assert.equal(problem.transient, false, stderr);
  }
  for (const stderr of [
    'Received disconnect from 127.0.0.1 port 22:2: Your account has expired; please contact your system administrator',
    'You are required to change your password immediately (administrator enforced).',
    'shell request failed on channel 0',
    'exec request failed on channel 0',
    'Invalid IdentityAgent environment variable name $broken-name',
    'vdollar_percent_expand: env var ${MISSING_SSH_VAR} has no value',
  ]) assert.equal(sshFailure(stderr, 'authentication').failure.transient, false, stderr);
  for (const stderr of ['Connection refused', 'Connection reset by peer', 'Connection timed out', 'No route to host', 'Could not resolve hostname host: Temporary failure in name resolution']) {
    assert.equal(sshFailure(stderr, 'authentication').failure.transient, true, stderr);
  }
});

test('windows coalesce startup and disconnect/pause only their own leases; context survives outages', async t => {
  let watches = 0, releases = 0;
  const { manager, remote, starts, stops, setHealth } = await setup(t, {
    monitorNetwork: () => { watches++; return () => { releases++; }; },
  });
  assert.equal(watches, 0, 'Local windows and saved hosts need no interface polling');
  await Promise.all([manager.select(1, remote), manager.select(2, remote)]);
  await ready(manager); await ready(manager, 2); assert.equal(starts(), 1);
  assert.equal(watches, 1);
  const context = { projectId: 1, taskId: 2, sessionId: 3, draft: 'unsent\nmessage', cursor: 'event-25' };
  await manager.saveContext(1, context, remote);
  await manager.disconnect(1, true);
  assert.equal(manager.snapshot(1).connection.phase, 'paused');
  assert.equal(manager.snapshot(2).connection.phase, 'ready'); assert.equal(stops(), 0);
  assert.equal(releases, 0);
  setHealth(false); manager.networkChanged();
  await until(() => starts(), value => value > 1);
  setHealth(true); await ready(manager, 2);
  assert.deepEqual(manager.snapshot(1).context, context);
  await manager.retry(1); await ready(manager);
  await manager.select(1, { kind: 'local' });
  assert.equal(manager.snapshot(1).context.draft, '');
  await manager.select(1, remote); await ready(manager);
  assert.deepEqual(manager.snapshot(1).context, context);
  const before = starts(); await manager.disconnect(1); await manager.disconnect(2); manager.networkChanged(); await delay(50);
  assert.equal(starts(), before); assert.equal(manager.snapshot(1).connection.phase, 'disconnected');
  assert.equal(releases, 1, 'The last released SSH lease stops the monitor');
  await manager.retry(1); await ready(manager); assert.equal(watches, 2);
  await manager.dispose(); assert.equal(releases, 2);
});

test('workspace selection, folds and panels survive relaunch per window and backend; old contexts remain valid', async t => {
  const { manager, remote, options } = await setup(t);
  const local = { kind: 'local' };
  const context = { projectId: 1, taskId: 2, sessionId: 3, draft: '', cursor: null };
  const workspace = {
    panel: 'browser', panelOpen: true, wideReview: false, closed: false, filter: null,
    openPanelTaskIds: [2, 8], collapsedTaskIds: [2, 8], projectSessions: [{ projectId: 1, taskId: 2, sessionId: 3 }, { projectId: null, taskId: 8, sessionId: 9 }],
  };
  await manager.saveContext(1, { ...context, workspace }, local);
  await manager.saveContext(2, context, local);
  await manager.select(1, remote);
  await manager.saveContext(1, { ...context, sessionId: 9, workspace: { ...workspace, panel: 'changes', wideReview: true, collapsedTaskIds: [], projectSessions: [] } }, remote);
  await manager.select(1, local);
  assert.equal(manager.snapshot(1).context.workspace.panel, 'browser');
  assert.equal(manager.snapshot(2).context.workspace, undefined);
  const reopened = new RemoteManager(options); await reopened.load(); reopened.attach(100); reopened.attach(200);
  closeWithFolder(t, reopened);
  assert.deepEqual(reopened.snapshot(100).context, { ...context, workspace });
  assert.deepEqual(reopened.snapshot(200).context, context);
  await reopened.select(100, remote);
  assert.equal(reopened.snapshot(100).context.sessionId, 9);
  assert.equal(reopened.snapshot(100).context.workspace.wideReview, true);
  assert.deepEqual(reopened.snapshot(100).context.workspace.projectSessions, []);
  for (const invalid of [
    { ...workspace, panel: 'unknown' }, { ...workspace, panelOpen: 1 },
    { ...workspace, filter: 'unknown' }, { ...workspace, secret: 'unexpected' }, { ...workspace, collapsedTaskIds: [0] },
    { ...workspace, collapsedTaskIds: Array.from({ length: 1001 }, (_, index) => index + 1) },
    { ...workspace, openPanelTaskIds: [0] }, { ...workspace, openPanelTaskIds: [2, 2] },
    { ...workspace, openPanelTaskIds: Array.from({ length: 1001 }, (_, index) => index + 1) },
    { ...workspace, projectSessions: [{ projectId: 1, taskId: 2, sessionId: null }] },
    { ...workspace, projectSessions: [workspace.projectSessions[0], workspace.projectSessions[0]] },
  ]) {
    assert.throws(() => validate.context({ ...context, workspace: invalid }));
  }
});

test('only native-picker grants or previously saved grants authorize custom SSH config and identity files', async t => {
  const { manager } = await setup(t);
  await assert.rejects(manager.saveHost({ ...host, configFile: '/untrusted/repository/ssh-config' }, null), /file picker/);
  manager.grantFile('config', '/chosen/config');
  const saved = await manager.saveHost({ ...host, configFile: '/chosen/config' }, null);
  assert.equal(saved.configFile, '/chosen/config');
  await assert.rejects(manager.saveHost({ ...host, identityFile: '/chosen/config' }, null), /file picker/);
});

test('credential and host-trust failures pause background recovery, manual retry is explicit, diagnostics redact unexpected errors', async t => {
  let attempts = 0; const interactive = [];
  const { manager, remote } = await setup(t, { connect: async options => {
    attempts++; interactive.push(options.interactive);
    if (attempts === 1) throw failure('authentication', 'authentication', 'Check SSH authentication.', 'authenticate');
    if (attempts === 2) throw failure('authentication', 'host-trust', 'Verify the host fingerprint.', 'verify-host');
    throw new Error('secret-password=do-not-log https://token@example.test');
  } });
  await manager.select(1, remote);
  await until(() => manager.snapshot(1).connection, value => value.phase === 'paused');
  manager.networkChanged(); await delay(40); assert.equal(attempts, 1);
  await manager.retry(1); await until(() => manager.snapshot(1).connection, value => value.failure?.code === 'host-trust');
  await delay(40); assert.equal(attempts, 2);
  await manager.retry(1); await until(() => attempts, value => value >= 3);
  await manager.disconnect(1);
  assert.deepEqual(interactive.slice(0, 3), [true, true, true]);
  assert.equal(JSON.stringify(manager.diagnostics(1)).includes('do-not-log'), false);
});

test('a hanging attempt is cancellable and a late completion cannot resurrect a disconnected window', async t => {
  const entered = deferred(); const finish = deferred(); let stopped = 0; let suppliedSignal;
  const { manager, remote } = await setup(t, { connect: async options => {
    suppliedSignal = options.signal; entered.resolve(); await finish.promise;
    return { exited: new Promise(() => undefined), close: async () => { stopped++; }, forward: async () => assert.fail('stale forward'), health: async () => assert.fail('stale health') };
  } });
  await manager.select(1, remote); await entered.promise;
  const disconnecting = manager.disconnect(1); await until(() => suppliedSignal.aborted, Boolean);
  finish.resolve(); await disconnecting;
  assert.equal(stopped, 1); assert.equal(manager.snapshot(1).connection.phase, 'disconnected');
});

test('challenge ownership is enforced and transferred when its window closes', async t => {
  const entered = deferred(); const lifetime = new AbortController();
  const challenge = { id: 'challenge-1', kind: 'credential', prompt: 'Password:', expiresAt: Date.now() + 10000 };
  const { manager, remote } = await setup(t, { connect: async options => {
    entered.resolve(); const reply = await options.ask(challenge, AbortSignal.any([options.signal, lifetime.signal]));
    assert.equal(reply, 'one-secret'); throw failure('authentication', 'authentication', 'Authentication finished.', 'authenticate');
  } });
  await manager.select(1, remote); await entered.promise; await manager.select(2, remote);
  await until(() => manager.snapshot(1).challenge, Boolean);
  assert.equal(manager.snapshot(2).challenge, null);
  assert.throws(() => manager.answer(2, 'challenge-1', 'stolen'));
  await manager.detach(1);
  assert.equal(manager.snapshot(2).challenge.id, 'challenge-1');
  manager.answer(2, 'challenge-1', 'one-secret');
  await until(() => manager.snapshot(2).connection, value => value.phase === 'paused');
  assert.throws(() => manager.answer(2, 'challenge-1', 'stale'));
});

test('forward bind conflicts are visible and retryable, and removing one window leaves another connected', async t => {
  const { manager, remote } = await setup(t); await manager.select(1, remote); await manager.select(2, remote); await ready(manager);
  const blocker = tcpServer(); const port = await listen(blocker);
  t.after(() => blocker.close());
  await manager.addForward(1, { remotePort: 8000, localPort: port, label: 'web' });
  const conflict = await until(() => manager.snapshot(1).forwards[0], value => value?.phase === 'conflict');
  assert.equal(conflict.boundPort, null);
  await new Promise(resolve => blocker.close(resolve));
  await manager.retryForward(1, conflict.id);
  await until(() => manager.snapshot(1).forwards[0], value => value?.phase === 'listening');
  await manager.disconnect(1);
  assert.equal(manager.snapshot(2).connection.phase, 'ready');
  const replacement = tcpServer(); await new Promise((resolve, reject) => { replacement.once('error', reject); replacement.listen(port, '127.0.0.1', resolve); }); replacement.close();
});

test('settings restore connections without interactive authentication and retain disconnected intent and drafts', async t => {
  const { manager, remote, root, options } = await setup(t); await manager.select(1, remote); await ready(manager);
  await manager.saveContext(1, { projectId: null, taskId: 4, sessionId: 5, draft: 'offline draft', cursor: 'delta' }, remote);
  await manager.disconnect(1); await manager.dispose();
  const calls = [];
  const restored = new RemoteManager({ ...options, connect: async input => { calls.push(input.interactive); throw failure('authentication', 'authentication', 'Unlock the key.', 'authenticate'); } });
  closeWithFolder(t, restored); await restored.load(); restored.attach(8);
  assert.equal(restored.snapshot(8).context.draft, 'offline draft'); assert.equal(calls.length, 0);
  await restored.select(8, remote); await until(() => restored.snapshot(8).connection, value => value.phase === 'paused');
  await restored.dispose();
  const again = new RemoteManager({ ...options, connect: async input => { calls.push(input.interactive); throw failure('authentication', 'authentication', 'Unlock the key.', 'authenticate'); } });
  closeWithFolder(t, again); await again.load(); again.attach(9);
  await until(() => again.snapshot(9).connection, value => value.phase === 'paused'); assert.equal(calls.at(-1), false);
  const bytes = await readFile(join(root, 'settings.json'), 'utf8'); assert.equal(bytes.includes('one-secret'), false);
});

test('terminal forward targets are exact, loopback-only, window-owned and leave saved settings compatible', async t => {
  const { manager, remote, root, transports } = await setup(t);
  await manager.select(1, remote); await ready(manager);
  const targets = [], original = transports[0].forward;
  transports[0].forward = async (...args) => { targets.push(args[3]); return original(...args); };
  await manager.addForward(1, { remotePort: 4200, localPort: 0, label: 'Terminal :4200' }, '::1');
  await until(() => manager.snapshot(1), value => value.forwards[0]?.phase === 'listening');
  assert.equal(targets.at(-1), '::1');
  const id = manager.snapshot(1).forwards[0].id;
  await assert.rejects(manager.targetForward(1, id, '192.168.1.2'));
  await assert.rejects(manager.targetForward(2, id, '::1'));
  assert.equal(await manager.targetForward(1, id, '::1'), false);
  assert.equal(await manager.targetForward(1, id, '127.0.0.1'), true);
  await until(() => manager.snapshot(1), value => value.forwards[0]?.phase === 'listening');
  assert.equal(targets.at(-1), '127.0.0.1');
  const saved = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));
  const input = saved.windows[0].forwards[remote.hostId][0];
  assert.deepEqual(Object.keys(input).sort(), ['id', 'label', 'localPort', 'remotePort']);
  await manager.removeForward(1, id);
  await assert.rejects(manager.targetForward(1, id, '::1'));
});

test('automatic terminal forwards share leases and restore their port and target after relaunch', async t => {
  const { manager, remote, options, transports, root } = await setup(t);
  await manager.select(1, remote); await manager.select(2, remote); await ready(manager);
  const targets = [], forward = transports[0].forward;
  transports[0].forward = async (...args) => { targets.push(args[3]); return forward(...args); };
  await manager.addForward(1, { remotePort: 4200, localPort: 0, label: 'Terminal :4200' }, '::1');
  await until(() => manager.snapshot(1).forwards[0], value => value?.phase === 'listening');
  const port = manager.snapshot(1).forwards[0].boundPort;
  assert.ok(port >= 20000 && port <= 29999);
  await manager.addForward(2, { remotePort: 4200, localPort: 0, label: 'Terminal :4200' }, '::1');
  await until(() => manager.snapshot(2).forwards[0], value => value?.phase === 'listening');
  assert.equal(manager.snapshot(2).forwards[0].boundPort, port); assert.deepEqual(targets, ['::1']);
  const id = manager.snapshot(1).forwards[0].id;
  assert.equal(await manager.targetForward(1, id, '127.0.0.1'), true);
  await until(() => manager.snapshot(1).forwards[0], value => value?.phase === 'listening');
  assert.notEqual(manager.snapshot(1).forwards[0].boundPort, port);
  assert.equal(manager.snapshot(2).forwards[0].boundPort, port);
  await manager.disconnect(1); assert.equal(manager.snapshot(2).forwards[0].phase, 'listening');
  const saved = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['hosts', 'version', 'windows']);
  await manager.dispose();
  const restored = new RemoteManager(options); closeWithFolder(t, restored);
  await restored.load(); assert.equal(restored.hosts().length, 1);
  restored.attach(1); restored.attach(2);
  await ready(restored, 2).catch(error => { error.message += JSON.stringify(restored.snapshot(2).connection); throw error; });
  await until(() => restored.snapshot(2).forwards[0], value => value?.phase === 'listening');
  assert.equal(restored.snapshot(2).forwards[0].boundPort, port);
  const sidecar = JSON.parse(await readFile(join(root, 'settings.json.terminal-forwards.json'), 'utf8'));
  assert.equal(sidecar.definitions.find(value => value.forwardId === restored.snapshot(2).forwards[0].id).targetHost, '::1');
  await restored.dispose();
});

test('explicit retry of a shared terminal forward updates every owning window', async t => {
  const { manager, remote, transports } = await setup(t);
  await manager.select(1, remote); await manager.select(2, remote); await ready(manager);
  const forward = transports[0].forward;
  let reachable = false;
  transports[0].forward = async (...args) => ({ ...await forward(...args), reachable });
  for (const window of [1, 2]) {
    await manager.addForward(window, { remotePort: 4200, localPort: 0, label: 'Terminal :4200' }, '127.0.0.1');
    await until(() => manager.snapshot(window).forwards[0], value => value?.phase === 'unavailable' && value.boundPort);
  }
  const port = manager.snapshot(1).forwards[0].boundPort;
  reachable = true;
  await manager.retryForward(1, manager.snapshot(1).forwards[0].id);
  for (const window of [1, 2]) {
    assert.equal(manager.snapshot(window).forwards[0].phase, 'listening');
    assert.equal(manager.snapshot(window).forwards[0].boundPort, port);
  }
});

test('generic automatically allocated forwards retain OS allocation semantics', async t => {
  const { manager, remote, transports } = await setup(t);
  await manager.select(1, remote); await ready(manager);
  const ports = [], forward = transports[0].forward;
  transports[0].forward = async (...args) => { ports.push(args[1]); return forward(...args); };
  await manager.addForward(1, { remotePort: 8000, localPort: 0, label: 'Manual auto' });
  await until(() => manager.snapshot(1).forwards[0], value => value?.phase === 'listening');
  assert.deepEqual(ports, [0]);
});

test('askpass broker authenticates callers, returns transient credentials and denies all background prompts', async t => {
  const controller = new AbortController(); let prompts = 0;
  const broker = await createAskpass(async prompt => { prompts++; assert.equal(prompt.kind, 'credential'); return 'secret-value'; }, true, controller.signal);
  t.after(() => broker.close());
  const url = `http://127.0.0.1:${broker.env.ELEVENEX_ASKPASS_PORT}/`;
  assert.equal((await fetch(url, { method: 'POST', body: 'Password:' })).status, 403);
  const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${broker.env.ELEVENEX_ASKPASS_TOKEN}` }, body: 'Password:' });
  assert.equal(await response.text(), 'secret-value'); assert.equal(prompts, 1);
  const background = await createAskpass(async () => assert.fail('background prompt'), false, controller.signal); t.after(() => background.close());
  assert.equal((await fetch(`http://127.0.0.1:${background.env.ELEVENEX_ASKPASS_PORT}/`, { method: 'POST', headers: { Authorization: `Bearer ${background.env.ELEVENEX_ASKPASS_TOKEN}` }, body: 'Password:' })).status, 403);
});

test('askpass supports configured fingerprint hashes, confirmations and cancellable hardware notifications', async t => {
  const controller = new AbortController(); const prompts = []; let answer = 'yes'; let notificationSignal;
  const broker = await createAskpass(async (challenge, signal) => {
    prompts.push(challenge);
    if (challenge.kind !== 'notification') return answer;
    notificationSignal = signal;
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
  }, true, controller.signal);
  t.after(() => broker.close());
  const headers = { Authorization: `Bearer ${broker.env.ELEVENEX_ASKPASS_TOKEN}` };
  const url = `http://127.0.0.1:${broker.env.ELEVENEX_ASKPASS_PORT}/`;
  const fingerprint = Array.from({ length: 16 }, () => 'ab').join(':');
  assert.equal((await fetch(url, { method: 'POST', headers, body: `MD5:${fingerprint}\nAre you sure you want to continue connecting?` })).status, 200);
  assert.equal(prompts.at(-1).kind, 'trust');
  answer = 'no';
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, 'X-Elevenex-Askpass-Prompt': 'confirm' }, body: 'Add key to agent?' })).status, 403);
  assert.equal(prompts.at(-1).kind, 'confirmation');
  answer = 'yes';
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, 'X-Elevenex-Askpass-Prompt': 'confirm' }, body: 'Add key to agent?' })).status, 200);
  const pending = new AbortController();
  const notification = fetch(url, { method: 'POST', headers: { ...headers, 'X-Elevenex-Askpass-Prompt': 'none' }, body: 'Touch your security key', signal: pending.signal });
  const cancelled = assert.rejects(notification, /abort/i);
  await until(() => notificationSignal, Boolean);
  assert.equal(prompts.at(-1).kind, 'notification');
  assert.equal((await fetch(url, { method: 'POST', headers, body: 'Security key PIN:' })).status, 200, 'PIN requests coexist with informational prompts');
  pending.abort(); await cancelled;
  await until(() => notificationSignal.aborted, Boolean);
});

test('default SSH config discovery and the real display environment are delegated to the native client', async t => {
  if (process.platform === 'win32') return t.skip('POSIX launcher fixture');
  const root = await mkdtemp(join(tmpdir(), 'ex-ssh-native-defaults-'));
  const previousPath = process.env.PATH; const previousDisplay = process.env.DISPLAY;
  await writeFile(join(root, 'ssh'), '#!/bin/sh\nprintf "%s" "$DISPLAY"\n', { mode: 0o700 });
  process.env.PATH = `${root}:${previousPath}`; process.env.DISPLAY = 'fixture-real-display';
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = previousDisplay;
    await rm(root, { recursive: true, force: true });
  });
  const session = await spawnSsh({ ...host, id: 'defaults' }, 'true', async () => null, true, new AbortController().signal, '');
  let output = ''; session.child.stdout.on('data', bytes => { output += bytes; }); await session.exited; await session.stop();
  assert.equal(session.child.spawnargs.includes('-F'), false, 'OpenSSH selects its own user and system configuration');
  assert.equal(session.child.spawnargs.some(value => value.startsWith('BatchMode=')), false, 'interactive connections retain configured BatchMode');
  assert.equal(output, 'fixture-real-display');
});

test('native OpenSSH configuration owns connection policy while the app reserves its command session', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ex-ssh-config-')); const config = join(root, 'config');
  // Like a real ~/.ssh: Win32-OpenSSH rejects a config that other accounts can access, which a Temp folder may allow.
  if (process.platform === 'win32') await require('../dist/remote/windows-private-directory').restrictToCurrentUser(root, AbortSignal.timeout(10000));
  const clients = new Set();
  const blackhole = tcpServer(socket => { clients.add(socket); socket.once('close', () => clients.delete(socket)); });
  const jumpPort = await listen(blackhole);
  t.after(async () => { for (const socket of clients) socket.destroy(); await new Promise(resolve => blackhole.close(resolve)); });
  await writeFile(config, 'Host dev-alias\n HostName 127.0.0.1\n User nobody\n Port 1\n ProxyJump jump-alias\n ForwardAgent yes\n StrictHostKeyChecking no\n VerifyHostKeyDNS yes\n UpdateHostKeys yes\n FingerprintHash md5\n ForwardX11 yes\n Tunnel yes\n PermitLocalCommand yes\n LocalCommand true\n ConnectTimeout 42\n ConnectionAttempts 3\n ServerAliveInterval 17\n ServerAliveCountMax 8\n NumberOfPasswordPrompts 4\n LogLevel QUIET\n ControlMaster auto\n ControlPath /chosen/control.sock\n ControlPersist 90\n RequestTTY force\n RemoteCommand false\n StdinNull yes\n ForkAfterAuthentication yes\n SessionType none\n LocalForward 9999 localhost:80\n RemoteForward 9998 localhost:81\n DynamicForward 9997\nHost jump-alias\n HostName 127.0.0.1\n Port 1\n');
  await writeFile(config, (await readFile(config, 'utf8')).replace('Host jump-alias\n HostName 127.0.0.1\n Port 1', `Host jump-alias\n HostName 127.0.0.1\n Port ${jumpPort}\n IdentityAgent none\n IdentityFile none`));
  const controller = new AbortController();
  const ssh = await spawnSsh({ ...host, id: 'host', configFile: config }, 'true', async () => null, false, controller.signal, '');
  ssh.child.stdout.resume(); ssh.child.stderr.resume();
  t.after(async () => { controller.abort(); await ssh.stop(); await rm(root, { recursive: true, force: true }); });
  const output = await new Promise((resolve, reject) => {
    // Win32-OpenSSH stalls on ordinary pipes after its first stderr write, as the app's own spawn documents.
    const pipe = process.platform === 'win32' ? 'overlapped' : 'pipe';
    const child = spawn('ssh', ['-G', ...ssh.child.spawnargs.slice(1, -1)], { stdio: ['ignore', pipe, pipe] }); let out = ''; let err = '';
    child.stdout.on('data', bytes => { out += bytes; }); child.stderr.on('data', bytes => { err += bytes; }); child.once('error', reject); child.once('exit', code => code === 0 ? resolve(out) : reject(new Error(err)));
  });
  for (const line of ['hostname 127.0.0.1', 'user nobody', 'port 1', 'proxyjump jump-alias', 'forwardagent yes',
    'stricthostkeychecking false', 'verifyhostkeydns true', 'updatehostkeys true', 'fingerprinthash MD5',
    'forwardx11 yes', 'tunnel point-to-point', 'permitlocalcommand yes', 'localcommand true', 'connecttimeout 42',
    'connectionattempts 3', 'serveraliveinterval 17', 'serveralivecountmax 8', 'numberofpasswordprompts 4',
    'clearallforwardings no', 'controlmaster false', 'controlpath /chosen/control.sock', 'controlpersist 90', 'requesttty false',
    'stdinnull no', 'forkafterauthentication no', 'sessiontype default',
    'localforward 9999 [localhost]:80', 'remoteforward 9998 [localhost]:81', 'dynamicforward 9997']) assert.ok(output.includes(line), `${line}\n${output}`);
  // The app's -v reports login progress; SshStderr keeps that output out of diagnostics.
  assert.match(output, /^loglevel DEBUG1?$/m);
  assert.equal(output.includes('remotecommand false'), false);
});

test('a real SSH connection hanging before its server banner is cancelled and its local resources are removed', async t => {
  const sockets = new Set();
  const blackhole = tcpServer(socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  const port = await listen(blackhole);
  const root = await mkdtemp(join(tmpdir(), 'ex-ssh-hang-')); const config = join(root, 'config'); await writeFile(config, '');
  const started = Date.now();
  const ssh = await spawnSsh({ ...host, id: 'blackhole', host: '127.0.0.1', configFile: config, port }, 'true', async () => assert.fail('unexpected authentication'), false, AbortSignal.timeout(500), '');
  ssh.child.stdout.resume(); ssh.child.stderr.resume();
  const privateConfig = ssh.child.spawnargs[ssh.child.spawnargs.indexOf('-F') + 1];
  t.after(async () => { await ssh.stop(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => blackhole.close(resolve)); await rm(root, { recursive: true, force: true }); });
  await ssh.exited; await ssh.stop(); assert.ok(Date.now() - started < 5000);
  await assert.rejects(readFile(privateConfig), { code: 'ENOENT' });
});

test('SSH stderr reports login progress and keeps verbose output out of failure diagnostics', () => {
  const { SshStderr } = require('../dist/remote/ssh-authentication');
  const states = []; const stderr = new SshStderr(state => states.push(state));
  let kept = stderr.write('OpenSSH_10.0p2, LibreSSL 3.3.6\r\ndebug1: Connecting to host [10.0.0.1] port 22.\ndebug1: Authenticating to host:22 as \'me\'\ndebug1: Offering public key: k ED25519 SHA256:x agent\ndebug1: Server acc');
  assert.deepEqual(states, ['authenticating']);
  kept += stderr.write('epts key: k ED25519 SHA256:x agent\n');
  assert.equal(stderr.authentication, 'key-accepted');
  kept += stderr.write('sign_and_send_pubkey: signing failed for ED25519 "k" from agent: agent refused operation\ndebug1: Next authentication method: password\n');
  kept += stderr.write('Authenticated to host ([10.0.0.1]:22) using "publickey".\nTransferred: sent 1, received 2 bytes, in 0.1 seconds\nEX11_CONFIGURATION: Invalid archive size');
  kept += stderr.end();
  assert.deepEqual(states, ['authenticating', 'key-accepted', 'authenticating', 'authenticated']);
  assert.equal(kept, 'sign_and_send_pubkey: signing failed for ED25519 "k" from agent: agent refused operation\nEX11_CONFIGURATION: Invalid archive size');
  // -v echoes a multi-line command; only its first line carries the debug prefix.
  const command = "sh -c 'set -eu\nprintf \\'EX11_COMPATIBILITY: Install %s\\' head\nsh source.sh'";
  const echoed = new SshStderr(undefined, command);
  const lines = command.split('\n');
  assert.equal(echoed.write(`debug1: Sending command: ${lines[0]}\n${lines[1]}\n${lines[2].slice(0, 5)}\n'sh' n'est pas reconnu en tant que commande interne\n`) + echoed.end(),
    "'sh' n'est pas reconnu en tant que commande interne\n", 'a truncated echo is dropped and real output kept');
  const multiplexed = new SshStderr(); multiplexed.write('debug1: mux_client_request_session: master session id: 6\n');
  assert.equal(multiplexed.authentication, 'authenticated');
});

test('Windows runs a native OpenSSH client that can reach the Windows agent pipe', async () => {
  const { sshExecutable } = require('../dist/remote/ssh');
  const files = new Set(['C:\\Program Files\\Git\\usr\\bin\\ssh.exe', 'C:\\Program Files\\Git\\usr\\bin\\msys-2.0.dll',
    'C:\\cygwin64\\bin\\ssh.exe', 'C:\\cygwin64\\bin\\cygwin1.dll', 'C:\\Program Files\\OpenSSH\\ssh.exe', 'D:\\Windows\\System32\\OpenSSH\\ssh.exe']);
  const exists = async path => files.has(path);
  const Path = 'relative\\bin;C:\\Program Files\\Git\\usr\\bin;"C:\\cygwin64\\bin";C:\\Program Files\\OpenSSH';
  assert.equal(await sshExecutable({ Path, SystemRoot: 'D:\\Windows' }, 'win32', exists), 'C:\\Program Files\\OpenSSH\\ssh.exe', 'a newer native install on PATH wins; MSYS and Cygwin builds are skipped');
  assert.equal(await sshExecutable({ PATH: 'C:\\Program Files\\Git\\usr\\bin', SYSTEMROOT: 'D:\\Windows' }, 'win32', exists), 'D:\\Windows\\System32\\OpenSSH\\ssh.exe');
  assert.equal(await sshExecutable({ Path: '' }, 'win32', async () => false), 'ssh', 'a missing client still reports the usual launch failure');
  assert.equal(await sshExecutable({ PATH: '/usr/bin' }, 'linux', () => assert.fail('POSIX uses the normal lookup')), 'ssh');
});

test('Windows private SSH directories get an explicit ACL for the user, SYSTEM and Administrators', async () => {
  const { restrictToCurrentUser, currentUserSid } = require('../dist/remote/windows-private-directory');
  const calls = [];
  const run = async (tool, args) => { calls.push([tool, ...args]); return tool === 'whoami.exe' ? '"leopc\\melki","S-1-5-21-815717044-4133416403-2641246385-1001"\r\n' : ''; };
  await restrictToCurrentUser('C:\\Users\\Me\\AppData\\Local\\Temp\\elevenex-ssh-x', new AbortController().signal, run);
  assert.deepEqual(calls.at(-1), ['icacls.exe', 'C:\\Users\\Me\\AppData\\Local\\Temp\\elevenex-ssh-x', '/inheritance:r', '/grant:r',
    '*S-1-5-21-815717044-4133416403-2641246385-1001:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
  await assert.rejects(currentUserSid(new AbortController().signal, async () => 'Informations sur l’utilisateur indisponibles'), /SID is unavailable/);
  const { sshFailure } = require('../dist/remote/failure');
  const problem = sshFailure('Bad permissions. Try removing permissions for user: UNKNOWN\\\\UNKNOWN (S-1-5-21-1-2-3-4) on file C:/Users/me/.ssh/config.\r\nBad owner or permissions on C:/Users/me/.ssh/config\r\n', 'authentication').failure;
  assert.match(problem.message, /other accounts can access it/); assert.equal(problem.code, 'configuration');
});
