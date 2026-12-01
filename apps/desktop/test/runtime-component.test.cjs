const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chmod, mkdtemp, mkdir, readdir, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { componentKey, installRuntimeComponent } = require('../dist/backend/component-installer');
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

test('FFmpeg reuses an equivalent legacy installation without requesting an archive', async t => {
  const { cache, offline } = await setup(t);
  const legacy = join(cache, key);
  await mkdir(legacy, { recursive: true });
  const entry = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const binary = join(legacy, entry);
  await writeFile(binary, 'video runtime');
  await chmod(binary, 0o700);
  const expected = await componentKey(legacy, 'ffmpeg');
  await writeFile(join(legacy, 'ffmpeg.LICENSE'), 'license metadata changed');
  assert.equal(await componentKey(legacy, 'ffmpeg'), expected);
  const request = t.mock.method(globalThis, 'fetch', async () => assert.fail('cached runtime must not fetch'));
  const installed = await installRuntimeComponent(cache, offline, url, expected, 'a'.repeat(64), [entry], AbortSignal.timeout(2000), 'ffmpeg');
  assert.equal(installed, join(cache, expected));
  assert.equal(await readFile(join(installed, entry), 'utf8'), 'video runtime');
  assert.equal(await readFile(binary, 'utf8'), 'video runtime');
  assert.equal(request.mock.callCount(), 0);
});

test('ONNX updates follow package code and native libraries, independently of the Whisper adapter', async t => {
  const { cache } = await setup(t);
  const native = join(cache, 'node_modules/onnxruntime-node');
  await mkdir(native, { recursive: true });
  await mkdir(join(cache, 'node_modules/onnxruntime-common'));
  await writeFile(join(native, 'package.json'), '{"main":"index.js"}');
  await writeFile(join(native, 'binding.node'), 'native code');
  const baseline = await componentKey(cache, 'onnx');
  await writeFile(join(cache, 'whisper.cjs'), 'adapter for an older engine');
  await writeFile(join(native, 'README.md'), 'new documentation');
  await writeFile(join(native, 'package.json'), '{ "main": "index.js" }\n');
  assert.equal(await componentKey(cache, 'onnx'), baseline);
  await writeFile(join(native, 'binding.node'), 'security patch');
  assert.notEqual(await componentKey(cache, 'onnx'), baseline);
});

test('a combined engine can seed both components without downloading or copying unrelated packages', async t => {
  const { cache, offline } = await setup(t);
  const runtimes = join(offline, 'runtimes');
  const backend = join(runtimes, `runtime-${'d'.repeat(40)}-linux-x64`, 'backend');
  const modules = join(backend, 'node_modules');
  for (const name of ['ffmpeg-static', 'onnxruntime-common', 'onnxruntime-node', 'unrelated']) {
    await mkdir(join(modules, name), { recursive: true });
    await writeFile(join(modules, name, 'package.json'), '{}');
  }
  const entry = join('node_modules', 'onnxruntime-node', 'binding.node');
  await writeFile(join(backend, entry), 'matching native runtime');
  const expected = await componentKey(backend, 'onnx');
  const request = t.mock.method(globalThis, 'fetch', async () => assert.fail('matching runtime must not fetch'));
  const installed = await installRuntimeComponent(cache, offline, url, expected, 'a'.repeat(64), [entry], AbortSignal.timeout(2000), 'onnx', runtimes);
  assert.deepEqual((await readdir(join(installed, 'node_modules'))).sort(), ['onnxruntime-common', 'onnxruntime-node']);
  assert.equal(await readFile(join(installed, entry), 'utf8'), 'matching native runtime');
  const ffmpeg = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const ffmpegPackage = join(modules, 'ffmpeg-static');
  await writeFile(join(ffmpegPackage, ffmpeg), 'matching video runtime');
  await chmod(join(ffmpegPackage, ffmpeg), 0o700);
  const videoKey = await componentKey(ffmpegPackage, 'ffmpeg');
  const video = await installRuntimeComponent(join(cache, 'video'), offline, url, videoKey, 'a'.repeat(64), [ffmpeg], AbortSignal.timeout(2000), 'ffmpeg', runtimes);
  assert.equal(await readFile(join(video, ffmpeg), 'utf8'), 'matching video runtime');
  assert.equal(request.mock.callCount(), 0);
});
