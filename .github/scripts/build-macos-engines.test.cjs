const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { test } = require('node:test');

// Use the Bash job's actual exit status. A successful last wait must not
// conceal a failed compiler or helper test and allow partial publication.
test('both Mac compilers have independent caches and all three results gate uploads',
  { skip: process.platform === 'win32' }, () => {
    const script = join(__dirname, 'build-macos-engines.sh');
    const fixture = `
      node() {
        if [[ "$1" == --test ]]; then
          echo tests
          [[ "$FAIL" != tests ]]
        else
          echo "$2 $CARGO_TARGET_DIR"
          [[ "$FAIL" != "$2" ]]
        fi
      }
      source "$1"
    `;
    for (const failure of ['', 'tests', 'macos-arm64', 'macos-x64']) {
      const { status, stderr, stdout } = spawnSync('bash', ['-c', fixture, 'fixture', script], {
        encoding: 'utf8', timeout: 5000,
        env: { ...process.env, RUNNER_ENVIRONMENT: 'self-hosted', RUNNER_TOOL_CACHE: '/tool cache', FAIL: failure },
      });
      assert.equal(status, failure ? 1 : 0, stderr || failure);
      assert.deepEqual(stdout.trim().split('\n').sort(), [
        'macos-arm64 /tool cache/elevenex-engine/target/release-macos-arm64',
        'macos-x64 /tool cache/elevenex-engine/target/release-macos-x64',
        'tests',
      ]);
    }
  });
