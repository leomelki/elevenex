import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { plan } from './pr-checks.cjs';

// Use the YAML parser already installed with the workspace lint toolchain.
const desktop = createRequire(new URL('../../apps/desktop/package.json', import.meta.url));
const yaml = createRequire(desktop.resolve('eslint'))('js-yaml');
const parse = path => yaml.load(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
const workflow = parse('workflows/pr-checks.yml');
const { jobs } = workflow;

// These conditions use the common string/boolean subset of JS and Actions.
// In particular an output of 'false' is a nonempty string, hence truthy.
function evaluate(expression, context) {
  return runInNewContext(expression.replace(/^\$\{\{|\}\}$/g, ''), context, { timeout: 1000 });
}

test('PR permissions and runner decisions come from event identity, including on forks', () => {
  for (const name of readdirSync(new URL('../workflows/', import.meta.url)).filter(name => name.endsWith('.yml'))) {
    parse('workflows/' + name);
  }
  for (const name of readdirSync(new URL('../actions/', import.meta.url))) parse('actions/' + name + '/action.yml');
  assert.equal(workflow.on, 'pull_request');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(parse('workflows/desktop-ci.yml').on.pull_request, undefined);
  const checks = parse('workflows/reusable-check-desktop.yml').jobs.checks;
  for (const trusted of [true, false]) {
    const repo = { full_name: trusted ? 'org/project' : 'fork/project' };
    const context = {
      github: { repository: 'org/project', event: { pull_request: { head: { repo } } } },
      vars: { BUILD_RUNNER_LABEL: 'private-linux', MACOS_BUILD_RUNNER_LABEL: 'private-mac' },
      success: () => true, cancelled: () => false,
    };
    for (const job of [jobs.plan, jobs.integration, jobs.required]) {
      assert.equal(evaluate(job['runs-on'], context), trusted ? 'private-linux' : 'ubuntu-24.04');
    }
    assert.equal(evaluate(jobs.mac['runs-on'], context), trusted ? 'private-mac' : 'macos-15');
    const allow = evaluate(jobs.desktop.with['allow-custom-runner'], context);
    assert.equal(allow, trusted);
    // Actions identifiers permit hyphens.
    assert.equal(evaluate(checks['runs-on'].replace('inputs.allow-custom-runner', 'allow'), { ...context, allow }),
      trusted ? 'private-linux' : 'ubuntu-22.04');
    for (const job of [jobs.plan, jobs.required]) {
      const cache = job.steps.find(step => step.uses?.startsWith('actions/cache/'));
      assert.equal(evaluate(cache.if, context), trusted);
      if (job === jobs.required) {
        assert.equal(evaluate(cache.if, { ...context, success: () => false }), false);
        assert.equal(evaluate(cache.if, { ...context, cancelled: () => true }), false);
      }
    }
  }
});

test('the actual job and step conditions build the web entry exactly once and only upload verified APKs', () => {
  for (const paths of [[], ['docs/ci.md'], ['apps/desktop/src/main.ts'], ['apps/engine/crates/git/src/lib.rs'],
    ['apps/android/app/src/checks/java/Policy.java'], ['apps/android/app/src/main/AndroidManifest.xml'],
    ['apps/renderer/src/app/phone/home.spec.ts'], ['apps/renderer/src/app/phone/home.ts'],
    ['scripts/phone-connect-test.mjs'], ['apps/engine/crates/remote/src/lib.rs'],
    ['.github/workflows/pr-checks.yml'], ['.github/workflows/release-assets.yml']]) {
    const { run } = plan('base', paths.map(path => ({ path, change: 'M' })));
    const outputs = Object.fromEntries(Object.entries(run).map(([name, value]) => [name, String(value)]));
    const context = { needs: { plan: { outputs } }, steps: { plan: { outputs } } };
    const workflowOnly = jobs.plan.steps.find(step => step.run?.includes('pr-workflow.test.mjs'));
    assert.equal(evaluate(workflowOnly.if, context), run.workflow && !run.desktop);
    for (const name of ['desktop', 'mac', 'integration']) {
      assert.equal(evaluate(jobs[name].if, context), run[name]);
    }
    if (!run.integration) continue;
    const steps = jobs.integration.steps.filter(step => !step.if || evaluate(step.if, context));
    const commands = steps.map(step => step.run || step.uses).join('\n');
    assert.equal(commands.includes('scripts/engine-test.mjs'), run.engine);
    assert.equal(commands.includes('scripts/phone-connect-test.mjs'), run.connect);
    assert.equal(commands.match(/phone:build|phone-connect-test\.mjs/g)?.length ?? 0, Number(run.connect || run.apk));
    assert.equal(commands.includes('actions/setup-rust'), run.engine || run.connect || run.apk);
    assert.equal(commands.includes('android.mjs'), run.android || run.apk);
    assert.equal(evaluate(jobs.integration.env.ANDROID_MODE, context), run.apk ? 'apk' : 'check');
    assert.equal(commands.includes('actions/upload-artifact'), run.apk);
    if (run.apk) assert.ok(commands.indexOf('android.mjs') < commands.indexOf('actions/upload-artifact'));
    if (run.connect) {
      const trial = steps.find(step => step.run?.includes('scripts/phone-connect-test.mjs'));
      assert.equal(evaluate(trial.env.ELEVENEX_COMPILE_ENGINE_SUITE, context), String(run.engine));
      assert.match(commands, /electron\/install\.js[^]*cargo fetch --locked[^]*xvfb-run -a node scripts\/phone-connect-test/);
    }
    assert.doesNotMatch(commands, /phone:ios|xcodebuild|assembleRelease/);
  }
});
