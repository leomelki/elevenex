const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

// Run the real provisioning logic against tiny, local archives. Replace only
// the pinned hashes in this fixture so a bad download must still fail closed.
test('Android provisioner isolates hosted builds, reuses tools and rejects incomplete downloads', {
  skip: process.platform === 'win32' && !process.env.GIT_BASH,
}, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'Android CI '));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const script = readFileSync(join(__dirname, 'android.sh'), 'utf8').replaceAll('\r\n', '\n');
  const fixture = `
    uname() { echo 'Linux x86_64'; }
    curl() {
      echo fetch
      case "\${@: -1}" in
        *.sha256) printf fixture | sha256sum > "\${@: -1}" ;;
        *) printf '%s' "$payload" > "\${@: -1}" ;;
      esac
    }
    tar() { mkdir -p "\${@: -1}/bin"; printf '#!/bin/sh\\n' > "\${@: -1}/bin/java"; chmod +x "\${@: -1}/bin/java"; }
    unzip() {
      case "$2" in
        */platform-*) file=android.jar ;;
        */build-tools*) file=zipalign ;;
        */android-ndk*) file=toolchains/llvm/prebuilt/linux-x86_64/bin/clang ;;
        *) exit 1 ;;
      esac
      mkdir -p "$4/root/$(dirname "$file")"
      printf tool > "$4/root/$file"
    }
    RUNNER_TOOL_CACHE="$PWD/local tools"
    RUNNER_TEMP="$PWD/temp"
    GITHUB_ENV="$PWD/env"
    GITHUB_PATH="$PWD/path"
    : > "$GITHUB_ENV"
  `;
  const hash = require('node:crypto').createHash('sha1').update('fixture').digest('hex');
  function provision(mode, runner = 'self-hosted', payload = 'fixture') {
    const { status, stderr, stdout } = spawnSync(process.env.GIT_BASH || 'bash', ['-s', '--', mode], {
      cwd, input: fixture + script.replaceAll(/[a-f0-9]{40}/g, hash), encoding: 'utf8', timeout: 15000,
      env: { ...process.env, RUNNER_ENVIRONMENT: runner, payload },
    });
    assert.equal(status, payload === 'fixture' ? 0 : 1, stderr || stdout);
    if (payload !== 'fixture') return;
    const env = readFileSync(join(cwd, 'env'), 'utf8');
    assert.match(env, /ANDROID_USER_HOME=.*\/temp\/android-user/);
    assert.equal(env.includes('ANDROID_NDK_HOME='), mode === 'apk');
    assert.equal(env.includes('local tools'), runner === 'self-hosted');
    return stdout.match(/^fetch$/gm)?.length ?? 0;
  }
  assert.equal(provision('check'), 4);
  provision('apk', 'self-hosted', 'broken');
  assert.equal(provision('apk'), 1);
  assert.equal(provision('apk'), 0);
  assert.equal(provision('apk', 'github-hosted'), 5);
});
