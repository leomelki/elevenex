const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { gunzipSync } = require('node:zlib');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('Windows release checksums and desktop metadata describe the final executable', async t => {
  const { releasedEngines } = await import('../../scripts/server-engine.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'elevenex server '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(__dirname, '../../scripts/server-engine.mjs');
  const pack = () => promisify(execFile)(process.execPath, [script, 'windows-x64', '--pack-windows', directory]);
  await assert.rejects(pack(), /ENOENT/);
  const program = Buffer.from('final executable including the signature');
  await writeFile(join(directory, 'elevenex-engine.exe'), program);
  await pack();
  const name = 'elevenex-engine-windows-x64.gz';
  const packed = await readFile(join(directory, name));
  assert.deepEqual(gunzipSync(packed), program);
  assert.equal(await readFile(join(directory, name + '.sha256'), 'utf8'), `${digest(packed)}  ${name}\n`);
  const tag = 'runtime-' + 'a'.repeat(40);
  const file = (await releasedEngines(directory, tag))['windows-x64'];
  assert.equal(file.url, `https://github.com/leomelki/elevenex/releases/download/${tag}/${name}`);
  assert.equal(file.packed, digest(packed));
  assert.equal(file.bytes, packed.length);
  assert.equal(file.digest, digest(program));
  assert.ok(file.built > 0);
});
