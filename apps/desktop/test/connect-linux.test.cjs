const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { chmod, link, lstat, mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Duplex, PassThrough } = require('node:stream');
const { gunzipSync } = require('node:zlib');
const { linuxEnrollment, linuxInstaller } = require('../dist/connect/linux/bootstrap');
const { linuxSources } = require('../dist/connect/linux/sources');
const { LinuxBridges } = require('../dist/connect/linux/bridge');
const { LinuxStore } = require('../dist/connect/linux/store');
const { enroll } = require('../dist/connect/linux/enrollment');
const { newIdentity, approveDevice, pairingCode } = require('../dist/connect/identity');
const relay = require('../dist/connect/relay');

const version = 'a'.repeat(40);
const release = { version, tag: 'runtime-' + version };
const account = 'github:42';

async function temporary(t, directory = tmpdir()) {
  const path = await mkdtemp(join(directory, 'elevenex-connect-'));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 3 }));
  return path;
}

test('SSH bootstrap binds the existing workspace, engine and account and keeps the command free of private data', async () => {
  const namespace = 'a'.repeat(32);
  const { command, payload } = await linuxEnrollment(release, 'github', namespace, account);
  assert.ok(!command.includes(account));
  const script = gunzipSync(payload).toString();
  assert.ok(script.includes('.elevenex/desktop-remote-dev/' + namespace));
  assert.ok(script.includes('elevenex-connect-' + namespace + '.service'));
  assert.ok(script.includes(release.tag + '-linux-$arch'));
  assert.ok(script.includes(account));
  assert.ok(!script.includes('Installing the matching Elevenex engine'));
  const terminal = await linuxInstaller(release);
  assert.ok(terminal.includes('Installing the matching Elevenex engine'));
  assert.ok(terminal.includes('Allow remote shell access'));
  assert.ok(!script.includes('Allow remote shell access'));
  assert.ok(!terminal.includes(account));
  await assert.rejects(linuxEnrollment(release, 'google', undefined, account));
  await assert.rejects(linuxEnrollment(release, 'github', '../', account));
  await assert.rejects(linuxEnrollment(release, 'github', undefined, "github:1';echo unsafe"));
  await assert.rejects(linuxInstaller({ version, tag: 'runtime-bad' }));
});

test('the distribution loads with only the staged modules', { timeout: 20000 }, async t => {
  const root = await temporary(t);
  const { script } = await linuxSources();
  const shell = process.platform === 'win32' ? 'C:/Program Files/Git/bin/sh.exe' : 'sh';
  const unpack = spawn(shell, [], { cwd: root, stdio: ['pipe', 'ignore', 'inherit'] });
  unpack.stdin.on('error', () => {});
  unpack.stdin.end('set -eu\nstage=.\n' + script + '\n');
  try { assert.equal((await once(unpack, 'close'))[0], 0); }
  catch (error) {
    if (error.code === 'ENOENT' && process.platform === 'win32') return t.skip('No Git Bash');
    throw error;
  }
  const check = spawn(process.execPath, ['-e',
    "require('./app/connect/linux/cli');require('./app/remote/server-install');require('./client/browser-destination');require('./client/runtime-start')"],
    { cwd: root, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' }, stdio: 'inherit' });
  assert.equal((await once(check, 'close'))[0], 0);
});

test('Linux credentials reject public permissions, symlinks, extra hardlinks and unsafe parents', async t => {
  if (process.platform !== 'linux' || !process.getuid()) return t.skip('Requires an unprivileged Linux user');
  const root = await temporary(t, process.cwd());
  const store = new LinuxStore(root);
  const file = join(root, 'identity');
  assert.equal(await store.load(), null);
  await store.save('one');
  await store.save('two');
  assert.equal(await store.load(), 'two');
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  await chmod(file, 0o644);
  await assert.rejects(store.load());
  await assert.rejects(store.save('overwrite'));
  await chmod(file, 0o600);
  const other = join(root, 'other');
  await link(file, other);
  await assert.rejects(store.load());
  await rm(file);
  await symlink(other, file);
  await assert.rejects(store.load());
  await assert.rejects(store.save(null));
  assert.equal(await readFile(other, 'utf8'), 'two');
  await rm(file);
  await chmod(root, 0o755);
  await assert.rejects(store.save('new'));
  await chmod(root, 0o700);
  await store.save('new');
  await store.save(null);
  assert.equal(await store.load(), null);
});

test('an authenticated stream gets a join-only bridge, with bidirectional bytes and independent cleanup', { timeout: 10000 }, async t => {
  const root = await temporary(t);
  const runtime = join(root, 'runtime.cjs');
  await writeFile(runtime, `
    const assert = require('node:assert/strict');
    assert.deepEqual(process.argv.slice(2), ['bridge', process.cwd(), process.cwd(), '${version}', 'join']);
    assert.equal(process.env.SSH_AUTH_SOCK, undefined);
    process.stdin.pipe(process.stdout);
  `);
  const bridges = new LinuxBridges(root, { executable: process.execPath, runtime, installation: root, version });
  t.after(() => bridges.dispose());
  function connect() {
    const input = new PassThrough();
    const output = new PassThrough();
    const stream = Duplex.from({ readable: input, writable: output });
    stream.on('error', error => assert.equal(error.code, 'ABORT_ERR'));
    bridges.accept(stream);
    return { input, output, stream };
  }
  const first = connect();
  const second = connect();
  first.stream.destroy();
  const bytes = Buffer.from([1, 0, 0xff, 2]);
  const received = once(second.output, 'data');
  second.input.write(bytes);
  assert.deepEqual((await received)[0], bytes);
  // Duplex.from reports intentional destruction with ABORT_ERR before close.
  const closed = new Promise(resolve => second.stream.once('close', resolve));
  await bridges.dispose();
  await closed;
  assert.ok(connect().stream.destroyed);
});

for (const scenario of ['pending', 'wrong-account', 'wrong-code', 'unexpected-first', 'terminal-first']) {
  test('server enrollment ' + scenario, { timeout: 10000 }, async t => {
    const root = newIdentity();
    const actual = scenario === 'wrong-account' ? 'github:99' : account;
    const first = scenario.endsWith('-first');
    let id, compared = false, revoked = false, stored;
    const devices = () => {
      const self = { name: 'Server', id, online: true, pending: !first && !compared,
        grant: compared ? approveDevice(root, actual, root.id, null, id) : null };
      const owner = { name: 'Owner', id: root.id, online: true, pending: false, grant: null };
      return { account: actual, devices: first ? [self] : [owner, self] };
    };
    t.mock.method(relay, 'relay', () => {
      const socket = new EventEmitter();
      setTimeout(() => socket.emit('open'), 0);
      return socket;
    });
    t.mock.method(relay, 'request', async path => {
      if (path === 'login') return { url: 'https://connect.elevenex.app/auth/start/' + 'a'.repeat(43) };
      if (path === 'claim') return { account: actual, token: 't'.repeat(43) };
      if (path === 'devices') return devices();
      if (path === 'revoke') { revoked = true; return {}; }
      throw new Error('Unexpected request');
    });
    const operation = enroll({
      provider: 'github', name: 'Server', signal: AbortSignal.timeout(8000),
      expectedAccount: scenario === 'terminal-first' ? undefined : account,
      store: { load: async () => null, save: async value => { stored = value; } },
      open: async (_url, device) => { id = device; },
      compare: async (code, device) => {
        assert.equal(stored, undefined);
        assert.equal(device, id);
        assert.equal(code, pairingCode(actual, root.id, id));
        compared = true;
        return scenario === 'wrong-code' ? 'wrong' : code;
      },
    });
    if (scenario === 'pending' || scenario === 'terminal-first') {
      assert.equal(await operation, id);
      assert.equal(JSON.parse(stored).confirmed, true);
      assert.equal(compared, !first);
      assert.equal(revoked, false);
    } else {
      await assert.rejects(operation);
      assert.equal(stored, undefined);
      assert.equal(revoked, true);
    }
  });
}
