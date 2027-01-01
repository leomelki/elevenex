const assert = require('node:assert/strict');
const { test } = require('node:test');
const { affected, changes, plan, passed } = require('./pr-checks.cjs');

const base = '1'.repeat(40);
const record = (path, change = 'M') => ({ path, change });
const selected = run => Object.keys(run).filter(name => run[name] && name !== 'integration');

test('distinguish runtime, test and non-build inputs', () => {
  const cases = [
    [[], 'docs/phone.md', 'apps/ios/Elevenex.swift', 'scripts/phone-native/ios.mjs', 'apps/android/README.md'],
    [['desktop'], 'apps/renderer/src/app/phone/home.spec.ts', 'apps/desktop/src/main.ts',
      'apps/renderer/preview/main.ts', 'apps/renderer/src/app/workbench/workbench.component.ts', 'scripts/desktop-capture/scenarios/phone-chat.mjs'],
    [['desktop', 'connect', 'apk'], 'docs/design-system/project/tokens.css', 'elevenex-logo.svg',
      'apps/renderer/src/app/phone/index.html', 'apps/renderer/public/fonts/font.woff2', 'apps/renderer/src/app/ui/index.ts'],
    [['desktop', 'engine', 'connect', 'apk'], 'packages/shared/src/index.ts', 'pnpm-lock.yaml', 'package.json'],
    [['engine'], 'apps/engine/crates/mobile/src/tests/trial.rs', 'apps/engine/crates/mobile/src/tests.rs',
      'apps/engine/crates/git/tests/status.rs', 'apps/engine/crates/git/src/lib.rs'],
    [['engine', 'connect', 'apk'], 'apps/engine/crates/remote/src/lib.rs', 'apps/engine/crates/mobile/src/lib.rs',
      'apps/engine/crates/phone-host/build.rs', 'apps/engine/Cargo.lock'],
    [['engine', 'connect'], 'apps/engine/crates/server/tests/api/desktop.rs', 'apps/engine/crates/browser/src/guide.md'],
    [['connect'], 'apps/desktop/test/phone-connect.cjs', 'apps/desktop/test/phone-client/workspace.cjs', 'scripts/phone-connect-test.mjs'],
    [['android'], 'apps/android/app/src/checks/java/Policy.java', 'apps/android/app/src/androidTest/java/Trial.java'],
    [['android', 'apk'], 'apps/android/gradle/wrapper/gradle-wrapper.properties', 'apps/android/app/src/main/c/mobile_jni.c'],
    [['apk'], 'scripts/phone-native/android.mjs'],
    [['native'], 'scripts/phone-native.test.mjs'],
    [['workflow'], '.github/workflows/release-assets.yml'],
    [['mac'], 'apps/engine/crates/apps/native/macos/Input.m'],
  ];
  for (const [expected, ...paths] of cases) for (const path of paths) {
    assert.deepEqual(selected(plan(base, [record(path)]).run), expected, path);
  }
  assert.ok(affected('.github/workflows/pr-checks.yml').includes('apk'));
  assert.throws(() => changes('refs/heads/feature', base));
});

test('full stacked diff, later pushes, rename across owners and deletion', () => {
  const docs = Array.from({ length: 720 }, (_, i) => record('docs/' + i + '.md'));
  const production = record('apps/renderer/src/app/phone/main.ts', 'A');
  const broad = [...docs, production, record('apps/engine/crates/mobile/src/lib.rs')];
  const { digests, run } = plan(base, broad);
  assert.deepEqual(selected(run), ['desktop', 'engine', 'connect', 'apk']);
  assert.deepEqual(selected(plan(base, [...broad, record('docs/a\nb.md')], digests).run), []);
  const onlyTests = [...broad, record('apps/android/app/src/checks/c/check.c'), record('apps/renderer/a.spec.ts')];
  assert.deepEqual(selected(plan(base, onlyTests, digests).run), ['desktop', 'android']);
  assert.ok(plan(base, [...broad, record('apps/android/app/src/main/res/logo.xml', 'D')], digests).run.apk);
  const rename = [record('apps/android/app/src/main/res/logo.xml', 'D'), record('docs/logo.xml', 'A')];
  assert.deepEqual(selected(plan(base, rename).run), ['android', 'apk']);
  // Restoring no proof after failure or cancellation must still exercise the entire PR.
  assert.deepEqual(plan(base, [...broad, record('docs/x.md')]).run, run);
  assert.deepEqual(plan('2'.repeat(40), broad, digests).run, run);
  assert.deepEqual(selected(plan(base, broad, { ...digests, apk: 'corrupt' }).run), ['apk']);
  assert.deepEqual(selected(plan(base, broad.map(r => r === production ? record(r.path, 'M') : r), digests).run),
    ['desktop', 'connect', 'apk']);
});

test('only a successful aggregate can produce reusable results', () => {
  const { digests, run } = plan(base, [record('apps/android/build.gradle')]);
  const outputs = Object.fromEntries(Object.entries({ ...run, digests }).map(([k, v]) => [k, JSON.stringify(v)]));
  const needs = { plan: { result: 'success', outputs }, desktop: { result: 'skipped' },
    integration: { result: 'success' }, mac: { result: 'skipped' } };
  assert.deepEqual(passed(needs), digests);
  for (const name of Object.keys(needs)) {
    for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
      if (result !== needs[name].result) assert.throws(() => passed({ ...needs, [name]: { result, outputs } }));
    }
  }
  assert.throws(() => passed({ ...needs, plan: { result: 'success', outputs: {} } }));
});
