const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { downloadPinnedArchive, releaseResponse } = require('../dist/backend/download');
const { extractArchive } = require('../dist/backend/archive');
const { tar, archive } = require('./backend-fixtures.cjs');
const { Response } = globalThis;

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'elevenex-backend-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const signal = () => new AbortController().signal;
const url = 'https://github.com/leomelki/elevenex/releases/download/runtime-a/file.gz';
const extract = (path, destination) => extractArchive(path, destination, signal(), 'backend');

test('release redirects cannot leave approved HTTPS hosts or exceed the redirect limit', async () => {
  for (const location of ['http://github.com/asset', 'https://evil.test/asset', 'file:///tmp/asset', 'https://user@github.com/asset']) {
    let calls = 0;
    await assert.rejects(releaseResponse(url, signal(), async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location } });
    }), /approved HTTPS/);
    assert.equal(calls, 1);
  }
  await assert.rejects(releaseResponse(url, signal(), async () => new Response(null, { status: 302, headers: { location: url } })), /Too many/);
  await assert.rejects(releaseResponse(url, signal(), async () => new Response(null, { status: 404 })), /HTTP 404/);
});

test('a download has to be the file that was pinned, whole and not too large', async t => {
  const root = await temporary(t), body = archive(), pinned = createHash('sha256').update(body).digest('hex');
  const download = (name, bytes, headers) => downloadPinnedArchive(url, join(root, name), pinned, signal(), () => {}, async () => new Response(bytes, { headers }));
  await download('good', body);
  assert.deepEqual(await readFile(join(root, 'good')), body);
  await assert.rejects(download('other', Buffer.concat([body, Buffer.from('x')])), /checksum/);
  for (const length of ['1073741825', 'NaN', String(body.length + 1)])
    await assert.rejects(download(length, body, { 'content-length': length }), /size|Incomplete/);
});

test('archive extraction preserves file contents across decompression chunks and tar padding', async t => {
  const root = await temporary(t);
  const path = join(root, 'large.tar.gz');
  const body = Buffer.from('large file with different offsets\n'.repeat(12_001));
  await writeFile(path, archive([
    { name: 'backend/large', body },
    { name: 'backend/after', body: 'after large file' },
  ]));
  await extract(path, root);
  assert.deepEqual(await readFile(join(root, 'backend/large')), body);
  assert.equal(await readFile(join(root, 'backend/after'), 'utf8'), 'after large file');
});

test('safe extraction rejects traversal, links, devices, duplicate files and truncated archives', async t => {
  const root = await temporary(t);
  const cases = [
    [{ name: '../escape', body: 'unsafe' }],
    [{ name: '/backend/absolute', body: 'unsafe' }],
    [{ name: 'backend/../../escape', body: 'unsafe' }],
    [{ name: 'backend/C:drive', body: 'unsafe' }],
    [{ name: 'backend/link', type: '2' }],
    [{ name: 'backend/link', type: '1' }],
    [{ name: 'backend/device', type: '3' }],
    [{ name: 'backend/file', body: 'first' }, { name: 'backend/file', body: 'second' }],
  ];
  for (let index = 0; index < cases.length; index++) {
    const path = join(root, `${index}.tar.gz`);
    await writeFile(path, tar(cases[index]));
    await assert.rejects(extract(path, join(root, `out-${index}`)));
  }
  const truncated = join(root, 'truncated.tar.gz');
  await writeFile(truncated, archive().subarray(0, -12));
  await assert.rejects(extract(truncated, join(root, 'truncated')));
  await assert.rejects(readFile(join(root, 'escape')));
});

test('extracts archives created by the host tar, including PAX long UTF-8 paths', async t => {
  const root = await temporary(t);
  const { mkdir } = require('node:fs/promises');
  const path = `backend/${'long'.repeat(30)}/${'é'.repeat(70)}.js`;
  await mkdir(join(root, 'input', path, '..'), { recursive: true });
  await writeFile(join(root, 'input', path), 'long UTF-8 path');
  await promisify(execFile)('tar', ['--format=pax', '-czf', join(root, 'native.tar.gz'), '-C', join(root, 'input'), 'backend']);
  await extract(join(root, 'native.tar.gz'), join(root, 'output'));
  assert.equal(await readFile(join(root, 'output', path), 'utf8'), 'long UTF-8 path');
});
