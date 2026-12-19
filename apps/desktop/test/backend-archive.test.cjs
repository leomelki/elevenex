const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { cp, link, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { promisify } = require('node:util');
const { pruneStagedNodeModules, validateArchivableTree } = require('../../../scripts/archive-electron-backend');
const { extractBackend } = require('../dist/backend/archive');
const { restoreDriverLicenses } = require('../../../scripts/runtime-stage-utils');

const run = promisify(execFile);
const agentRequire = createRequire(require.resolve('../../../packages/browser-agent/package.json'));
const backendRequire = createRequire(require.resolve('../../backend/package.json'));

test('SQLite staging keeps the runtime binding and removes build intermediates', async t => {
  const modules = await mkdtemp(join(tmpdir(), 'elevenex-sqlite-archive-'));
  t.after(() => rm(modules, { recursive: true, force: true }));
  const release = join(modules, 'better-sqlite3/build/Release');
  await mkdir(join(release, 'obj.target'), { recursive: true });
  for (const file of ['better_sqlite3.node', 'sqlite3.a', 'test_extension.node', 'obj.target/better_sqlite3.node']) {
    await writeFile(join(release, file), 'fixture');
  }
  pruneStagedNodeModules(modules);
  assert.equal(await readFile(join(release, 'better_sqlite3.node'), 'utf8'), 'fixture');
  for (const file of ['sqlite3.a', 'test_extension.node', 'obj.target']) {
    await assert.rejects(stat(join(release, file)), { code: 'ENOENT' });
  }
});

test('browser runtime packages remain usable after final pruning and archive extraction', async t => {
  const root = await mkdtemp(join(tmpdir(), 'elevenex-backend-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = join(root, 'stage/backend/node_modules');
  await mkdir(modules, { recursive: true });
  for (const name of ['patchright-core', 'ffmpeg-static', 'patchright']) {
    await cp(dirname((name === 'patchright' ? agentRequire : backendRequire).resolve(`${name}/package.json`)), join(modules, name), { recursive: true, dereference: true });
  }
  // Staging restores the license files the driver's npm packages omit.
  restoreDriverLicenses(modules);
  // Installation-only dependencies must still be removed from the runtime.
  await mkdir(join(modules, 'https-proxy-agent'));
  pruneStagedNodeModules(modules);
  await assert.rejects(stat(join(modules, 'https-proxy-agent')), { code: 'ENOENT' });
  await assert.rejects(stat(join(modules, 'ffmpeg-static/install.js')), { code: 'ENOENT' });

  const archive = join(root, 'backend.tar.gz');
  await run('tar', ['-czf', archive, '-C', join(root, 'stage'), 'backend']);
  const extracted = join(root, 'extracted');
  await mkdir(extracted);
  await run('tar', ['-xzf', archive, '-C', extracted]);
  // Remove the source tree so resolution cannot accidentally use staged files.
  await rm(join(root, 'stage'), { recursive: true });
  const extractedModules = join(extracted, 'backend/node_modules');
  const driverRoot = join(extractedModules, 'patchright-core');
  const { stdout } = await run(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { chromium } = require(process.argv[1]);
    const { expect } = require(require('node:path').join(process.argv[1], '..', 'patchright', 'test.js'));
    expect(3).toBe(3);
    assert.equal(typeof chromium.launch, 'function');
    assert.equal(typeof chromium.executablePath(), 'string');
    const { Worker } = require('node:worker_threads');
    const { PLAYWRIGHT_WORKER_SOURCE } = require(process.argv[2]);
    const worker = new Worker(PLAYWRIGHT_WORKER_SOURCE, {
      eval: true, env: {}, execArgv: [],
      workerData: { artifacts: process.argv[3], modules: {
        'patchright-core': process.argv[1],
        'patchright/test': require('node:path').join(process.argv[1], '..', 'patchright', 'test.js'),
      } },
    });
    worker.once('error', error => { console.error(error); process.exit(1); });
    worker.on('message', async message => {
      if (message.type !== 'reply') return;
      assert.equal(message.error, undefined);
      assert.equal(message.value.length, 2);
      worker.postMessage({ type: 'dispose' }); await worker.terminate();
    });
    worker.postMessage({ type: 'snapshot', value: { rows: [], documents: [] } });
    worker.postMessage({ type: 'call', id: 1, op: 'prepare' });
  `, driverRoot, agentRequire.resolve('./dist/playwright-worker-source.js'), join(root, 'worker-artifacts')], { timeout: 10000 });
  assert.equal(stdout, '');
  const cli = await run(process.execPath, [join(driverRoot, 'cli.js'), 'install', '--dry-run', 'chromium', '--no-shell'], { timeout: 10000 });
  assert.match(cli.stdout, /chromium/i);
  for (const name of ['LICENSE', 'NOTICE', 'ThirdPartyNotices.txt', 'browsers.json']) {
    assert.ok((await stat(join(driverRoot, name))).isFile());
  }
  for (const name of ['LICENSE', 'NOTICE', 'test.js']) {
    assert.ok((await stat(join(extractedModules, 'patchright', name))).isFile());
  }
  assert.ok((await stat(join(driverRoot, 'bin'))).isDirectory());
  const ffmpegRoot = join(extractedModules, 'ffmpeg-static');
  const ffmpeg = join(ffmpegRoot, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const env = { ...process.env };
  delete env.FFREPORT;
  const video = await run(ffmpeg, ['-version'], { timeout: 10000, env });
  assert.match(video.stdout, /ffmpeg version/);
  assert.ok((await stat(join(ffmpegRoot, 'LICENSE'))).isFile());
});

test('runtime archives built from an accepted stage install, and links fail the build first', async t => {
  const root = await mkdtemp(join(tmpdir(), 'elevenex-backend-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backend = join(root, 'stage/backend');
  const bundle = join(backend, 'bin/Elevenex Agent.app/Contents/MacOS');
  await mkdir(bundle, { recursive: true });
  await writeFile(join(backend, 'main.cjs'), 'module.exports = 1;');
  await writeFile(join(bundle, 'Elevenex Agent'), 'agent', { mode: 0o755 });
  validateArchivableTree(backend);
  const archive = join(root, 'backend.tar.gz');
  await run('tar', ['-czf', archive, '-C', join(root, 'stage'), 'backend']);
  await extractBackend(archive, join(root, 'installed'), new AbortController().signal);
  assert.equal(await readFile(join(root, 'installed/backend/bin/Elevenex Agent.app/Contents/MacOS/Elevenex Agent'), 'utf8'), 'agent');

  // The desktop installer rejects these tar entries, so the build must name them.
  const alias = join(backend, 'bin/task-app-macos');
  if (process.platform === 'win32') await symlink(bundle, alias, 'junction');
  else await symlink('Elevenex Agent.app/Contents/MacOS/Elevenex Agent', alias);
  await link(join(backend, 'main.cjs'), join(backend, 'main-copy.cjs'));
  assert.throws(() => validateArchivableTree(backend), error =>
    /bin[\\/]task-app-macos \(symlink\)/.test(error.message) && /hard link to main/.test(error.message));
  await run('tar', ['-czf', archive, '-C', join(root, 'stage'), 'backend']);
  await assert.rejects(extractBackend(archive, join(root, 'rejected'), new AbortController().signal), /links or special files/);
});
