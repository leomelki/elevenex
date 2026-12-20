const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { mkdtemp, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Response } = globalThis;
const { installation, discover } = require('../dist/updates/feed');
const { DesktopUpdates } = require('../dist/updates/manager');
const { verifyInstaller, replaceAppImage } = require('../dist/updates/install');
const { stageMacUpdate } = require('../dist/updates/mac');

const version = 'a'.repeat(40);
const next = 'b'.repeat(40);
const metadata = { build: 20, channel: 'master', version, tag: 'runtime-' + version };
const current = installation(metadata, 'win32', 'x64', false);
const run = { run_number: 21, head_branch: 'master', head_sha: next, event: 'push', conclusion: 'success' };
const digest = createHash('sha256').update('verified').digest('hex');
const manifest = { desktopBuild: 21, version: next, ref: 'refs/heads/master', releaseTag: 'runtime-' + next, pullRequest: null,
  desktop: [{ archive: current.archive, sha256: digest }] };
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'elevenex-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function feed(build = run, release = manifest, download = () => new Response('verified')) {
  return async (url, options) => {
    if (url.hostname === 'api.github.com') {
      assert.equal(options.redirect, 'error');
      assert.equal(url.searchParams.get('branch'), 'master');
      assert.equal(url.searchParams.get('status'), 'success');
      assert.equal(url.searchParams.get('event'), 'push');
      return Response.json({ workflow_runs: [build] });
    }
    assert.equal(url.origin, 'https://github.com');
    if (url.pathname.endsWith('/manifest-new-desktop.json')) return Response.json(release);
    assert.ok(url.pathname.endsWith('/runtime-' + next + '/' + current.archive));
    return download(options.signal);
  };
}

test('published installer names follow the native package and architecture, previews stay isolated', () => {
  for (const [platform, arch, image, expected] of [
    ['win32', 'x64', false, 'windows-x64.exe'], ['darwin', 'arm64', false, 'macos-arm64.zip'],
    ['linux', 'x64', true, 'linux-x86_64.AppImage'], ['linux', 'x64', false, 'linux-amd64.deb'],
    ['linux', 'arm64', true, 'linux-arm64.AppImage'], ['linux', 'arm64', false, 'linux-arm64.deb'],
  ]) assert.equal(installation(metadata, platform, arch, image).archive, 'elevenex-new-desktop-' + expected);
  assert.equal(installation(metadata, 'darwin', 'x64', false), null);
  for (const overrides of [{ tag: 'runtime-pr-2-' + version }, { channel: 'dev' }, { build: null }]) {
    assert.equal(installation({ ...metadata, ...overrides }, 'win32', 'x64', false), null);
  }
});

test('rejects mismatched branches, previews, invalid assets and redirects, ignores earlier or repeated builds', async () => {
  const check = (build, release) => discover(current, AbortSignal.timeout(2000), feed(build, release));
  for (const changes of [{ run_number: 19 }, { head_sha: version }]) assert.equal(await check({ ...run, ...changes }), null);
  for (const changes of [{ head_branch: 'feature' }, { event: 'workflow_dispatch' }, { head_sha: '../escape' }, { conclusion: 'failure' }]) {
    await assert.rejects(check({ ...run, ...changes }));
  }
  for (const changes of [{ desktopBuild: 22 }, { ref: 'refs/heads/other' }, { pullRequest: 23 }, { version }, { desktop: [] },
    { desktop: [...manifest.desktop, ...manifest.desktop] }, { desktop: [{ archive: current.archive, sha256: 'bad' }] }]) {
    await assert.rejects(check(run, { ...manifest, ...changes }));
  }
  await assert.rejects(discover(current, AbortSignal.timeout(2000), async url => url.hostname === 'api.github.com'
    ? Response.json({ workflow_runs: [run] }) : Response.redirect('https://untrusted.invalid/')), /approved HTTPS/);
});

test('background checks start after launch, respect opt-out, and stop at shutdown', async t => {
  const root = await temporary(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  let calls = 0;
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const updates = new DesktopUpdates({ current, root, publish: state => { if (state.phase === 'current') finish(); },
    request: async () => {
      calls++;
      return Response.json({ workflow_runs: [{ ...run, run_number: 20 }] });
    } });
  await updates.start();
  t.mock.timers.tick(29_999);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await done;
  assert.equal(calls, 1);
  await updates.setAutomatic(false);
  t.mock.timers.tick(7 * 60 * 60_000);
  assert.equal(calls, 1);
  await updates.action('check');
  assert.equal(calls, 2);
  await updates.setAutomatic(true);
  await updates.dispose();
  t.mock.timers.tick(7 * 60 * 60_000);
  assert.equal(calls, 2);
});

test('one download across windows, verified installer, cancelled handoff, durable opt-out and cleanup', async t => {
  const root = await temporary(t);
  const changes = [], opened = [];
  let downloads = 0, installs = 0;
  const options = { root, current, request: feed(run, manifest, () => { downloads++; return new Response('verified'); }),
    publish: value => changes.push(value), open: url => opened.push(url), install: async (file, hash) => {
      await verifyInstaller(file, hash);
      installs++;
      return false;
    } };
  const updates = new DesktopUpdates(options);
  await updates.start();
  assert.equal(updates.state.automatic, true);
  await updates.setAutomatic(false);
  await updates.action('install');
  assert.equal(installs, 0);
  await Promise.all([updates.action('check'), updates.action('check')]);
  assert.equal(updates.state.phase, 'available');
  await updates.action('changes');
  assert.ok(opened[0].endsWith('/compare/' + version + '...' + next));
  await Promise.all([updates.action('download'), updates.action('download')]);
  assert.equal(downloads, 1);
  assert.equal(updates.state.phase, 'ready');
  await Promise.all([updates.action('install'), updates.action('install')]);
  assert.equal(installs, 1);
  assert.equal(updates.state.phase, 'ready');
  const staged = (await readdir(root)).find(entry => entry.startsWith('pending-'));
  assert.ok(changes.every((state, index) => state.revision === index + 1));
  await updates.dispose();
  const restart = new DesktopUpdates(options);
  await restart.start();
  assert.equal(restart.state.automatic, false);
  assert.equal(restart.state.phase, 'idle');
  await restart.action('check');
  assert.equal(restart.state.phase, 'ready');
  assert.equal(downloads, 1);
  await writeFile(join(root, staged, current.archive), 'changed');
  await restart.action('install');
  assert.equal(installs, 1);
  assert.match(restart.state.error, /Installation/);
  assert.deepEqual(await readdir(root), ['checks']);
  await restart.dispose();
});

test('cancellation and checksum mismatch clean up partial downloads and allow retry', async t => {
  const root = await temporary(t);
  let count = 0;
  const updates = new DesktopUpdates({ current, root, publish: () => undefined,
    request: feed(run, manifest, signal => {
      count++;
      if (count === 1) return new Promise((resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return new Response(count === 2 ? 'bad' : 'verified');
    }) });
  await updates.start();
  await updates.action('check');
  const first = updates.action('download');
  await updates.action('cancel');
  await first;
  assert.equal(updates.state.error, null);
  await updates.action('download');
  assert.match(updates.state.error, /verify/);
  assert.deepEqual(await readdir(root), []);
  await updates.action('download');
  assert.equal(updates.state.phase, 'ready');
  await updates.dispose();
});

test('macOS native feed only serves the staged ZIP and releases its listeners and socket', async t => {
  const file = join(await temporary(t), 'test.zip');
  await writeFile(file, 'verified');
  const native = new EventEmitter();
  let feedUrl;
  native.setFeedURL = ({ url }) => { feedUrl = url; };
  native.checkForUpdates = () => {
    void (async () => {
      assert.equal((await fetch(new URL('/', feedUrl))).status, 404);
      const { url } = await (await fetch(feedUrl)).json();
      assert.equal(await (await fetch(url)).text(), 'verified');
      native.emit('update-downloaded');
    })().catch(error => native.emit('error', error));
  };
  await stageMacUpdate(native, file);
  assert.deepEqual(native.eventNames(), []);
  await assert.rejects(fetch(feedUrl));
  native.checkForUpdates = () => native.emit('error', new Error('Rejected signature'));
  await assert.rejects(stageMacUpdate(native, file), /signature/);
  assert.deepEqual(native.eventNames(), []);
});

test('failed AppImage verification preserves the old file before atomic replacement', { skip: process.platform !== 'linux' }, async t => {
  const root = await temporary(t);
  const image = join(root, 'Elevenex.AppImage'), executable = join(root, 'elevenex'), file = join(root, 'download');
  const old = Buffer.concat([Buffer.alloc(8), Buffer.from([65, 73, 2])]);
  await writeFile(image, old);
  await writeFile(executable, '');
  await writeFile(file, 'verified');
  await assert.rejects(replaceAppImage(file, 'bad', image, root, executable));
  assert.deepEqual(await readFile(image), old);
  await replaceAppImage(file, digest, image, root, executable);
  assert.equal(await readFile(image, 'utf8'), 'verified');
});
