const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { archiveWindowsRuntime } = require('./stage-remote-runtime.js');

test('Windows SSH ZIP extracts with the existing PowerShell launcher layout', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'elevenex-ssh-zip-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, 'staged runtime');
  const packageDir = join(stage, 'node_modules', '.pnpm', 'fixture');
  await mkdir(packageDir, { recursive: true });
  await mkdir(join(stage, 'bin'));
  await writeFile(join(stage, 'bin/start-backend.ps1'), '# launcher');
  await writeFile(join(packageDir, 'index.js'), 'module.exports = 42;');
  await symlink(packageDir, join(stage, 'node_modules', 'fixture'), 'junction');
  const archive = join(root, 'runtime.zip');
  const extracted = join(root, 'extracted runtime');
  archiveWindowsRuntime(stage, archive);

  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath $env:ELEVENEX_TEST_ARCHIVE -DestinationPath $env:ELEVENEX_TEST_EXTRACT'], {
    env: { ...process.env, ELEVENEX_TEST_ARCHIVE: archive, ELEVENEX_TEST_EXTRACT: extracted },
    windowsHide: true,
  });
  const dependency = join(extracted, 'node_modules', 'fixture');
  assert.equal((await lstat(dependency)).isSymbolicLink(), false);
  assert.equal(await readFile(join(dependency, 'index.js'), 'utf8'), 'module.exports = 42;');
  assert.equal(await readFile(join(extracted, 'bin/start-backend.ps1'), 'utf8'), '# launcher');
});
