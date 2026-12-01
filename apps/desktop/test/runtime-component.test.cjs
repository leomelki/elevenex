const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, mkdir, readdir, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { installRuntimeComponent } = require('../dist/backend/component-installer');
const { tar } = require('./backend-fixtures.cjs');

const url = 'https://github.com/leomelki/elevenex/releases/download/runtime-fixture/component.tar.gz';
const key = 'b'.repeat(64);

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'elevenex-component-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, 'cache');
  const offline = join(root, 'offline');
  await mkdir(offline);
  return { cache, offline };
}

test('a pinned component is downloaded once across release URLs', async t => {
  const { cache, offline } = await setup(t);
  const archive = tar([{ name: 'component/whisper.cjs', body: 'module.exports = {};' }]);
  const digest = createHash('sha256').update(archive).digest('hex');
  const request = t.mock.method(globalThis, 'fetch', async () => new globalThis.Response(archive));
  const install = (version, checksum = digest) => installRuntimeComponent(cache, offline, version, key, checksum, ['whisper.cjs'], AbortSignal.timeout(2000));
  const first = await install(url);
  assert.equal(await readFile(join(first, 'whisper.cjs'), 'utf8'), 'module.exports = {};');
  assert.equal(await install(url.replace('fixture', 'other'), 'c'.repeat(64)), first);
  assert.equal(request.mock.callCount(), 1);
});

test('offline component archives require the pinned digest and all expected files', async t => {
  const { cache, offline } = await setup(t);
  const archive = tar([{ name: 'component/whisper.cjs', body: 'component' }]);
  const digest = createHash('sha256').update(archive).digest('hex');
  const source = join(offline, `${digest}.tar.gz`);
  const request = t.mock.method(globalThis, 'fetch', async () => assert.fail('offline install must not fetch'));
  const install = entries => installRuntimeComponent(cache, offline, url, key, digest, entries, AbortSignal.timeout(2000));
  await writeFile(source, 'corrupt');
  await assert.rejects(install(['whisper.cjs']), /checksum mismatch/);
  await writeFile(source, archive);
  await assert.rejects(install(['whisper.cjs', 'missing.node']), /incomplete/);
  assert.deepEqual(await readdir(cache), []);
  await install(['whisper.cjs']);
  assert.equal(request.mock.callCount(), 0);
});
