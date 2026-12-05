const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');
const { installRuntimeFfmpeg } = require('./install-runtime-ffmpeg.cjs');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'elevenex-ffmpeg-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dependency = join(root, 'node_modules', 'ffmpeg-static');
  await mkdir(dependency, { recursive: true });
  await writeFile(join(dependency, 'package.json'), JSON.stringify({
    'ffmpeg-static': {
      'executable-base-name': 'ffmpeg',
      'binary-release-tag': 'test-tag',
    },
  }));
  return { dependency, manifest: join(root, 'package.json') };
}

test('refreshes a stale release redirect and writes the binary with its available license', async t => {
  const { dependency, manifest } = await fixture(t);
  const licenseRequests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('.gz')) return new Response(gzipSync('ffmpeg binary'));
    if (url.pathname.endsWith('.README')) return new Response(null, { status: 404 });
    licenseRequests.push(url.href);
    return url.searchParams.has('retry') ? new Response('license') : { ok: false, status: 618 };
  });
  await installRuntimeFfmpeg(manifest, { npm_config_platform: 'win32', npm_config_arch: 'x64' });
  assert.equal(licenseRequests.length, 2);
  assert.equal(await readFile(join(dependency, 'ffmpeg.exe'), 'utf8'), 'ffmpeg binary');
  assert.equal(await readFile(join(dependency, 'ffmpeg.exe.LICENSE'), 'utf8'), 'license');
  assert.deepEqual((await readdir(dependency)).sort(), ['ffmpeg.exe', 'ffmpeg.exe.LICENSE', 'package.json']);
});

test('fails on a missing required binary and leaves the install safe to retry', async t => {
  const { dependency, manifest } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async url => url.pathname.endsWith('.gz')
    ? new Response(null, { status: 404 }) : new Response('metadata'));
  await assert.rejects(installRuntimeFfmpeg(manifest), /returned HTTP 404/);
  assert.deepEqual(await readdir(dependency), ['package.json']);
});
