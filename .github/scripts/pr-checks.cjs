const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');

const integration = ['engine', 'connect', 'android', 'apk'];
const checks = ['desktop', ...integration, 'mac', 'native', 'workflow'];
const web = ['desktop', 'connect', 'apk'];
const rust = ['engine', 'connect', 'apk'];
const contracts = ['desktop', 'engine', 'connect'];
const workspace = [...web, 'engine'];

// Keep test inputs out of the production footprint. The phone imports shared
// renderer components outside phone/, and the engine tests bundle TS sources.
function affected(path) {
  if (path === 'docs/design-system/project/tokens.css') return web;
  if (path.startsWith('docs/') || path.startsWith('apps/ios/') || path === 'scripts/phone-native/ios.mjs'
    || /(^|\/)(README|AGENTS|GEMINI|CLAUDE)\.md$/.test(path)) return [];
  if (path.startsWith('.github/')) {
    if (/^\.github\/(workflows\/pr-checks\.yml|scripts\/pr-checks\.cjs)$/.test(path)) return checks;
    if (path.startsWith('.github/actions/setup-js/')) return [...workspace, 'workflow'];
    if (path.startsWith('.github/actions/setup-rust/')) return [...rust, 'workflow'];
    if (path === '.github/workflows/reusable-check-desktop.yml') return ['desktop', 'workflow'];
    if (/^\.github\/(workflows\/|actions\/|scripts\/pr-workflow\.test\.mjs)/.test(path)) return ['workflow'];
    if (/^\.github\/scripts\/android\.(sh|mjs)$/.test(path)) return ['android', 'apk'];
    return []; // The plan always runs workflow and release-script tests.
  }
  if (path.startsWith('apps/android/')) {
    return /^apps\/android\/app\/src\/(checks|androidTest|test)\//.test(path) ? ['android'] : ['android', 'apk'];
  }
  if (/^scripts\/phone-native(\.mjs|\/)/.test(path)) return ['apk'];
  if (path === 'scripts/phone-native.test.mjs') return ['native'];
  if (/^(apps\/engine\/crates\/apps\/native\/macos\/|scripts\/(.*task-app-macos|test-task-app-supervisor|fixtures\/task-app-))/.test(path)) return ['mac'];
  if (path.startsWith('apps/engine/')) {
    if (/^apps\/engine\/crates\/(connect\/tests\/desktop\/|server\/tests\/api\/desktop\.rs)/.test(path)) return ['engine', 'connect'];
    if (/\/(tests|benches)(\/|\.rs$)/.test(path) || path.endsWith('/ARCHITECTURE.md')) return ['engine'];
    // mobile's production path dependencies, including connect -> remote -> base.
    if (!path.startsWith('apps/engine/crates/') || /^apps\/engine\/crates\/(base|remote|connect|mobile|phone-host)\//.test(path)) return rust;
    if (/^apps\/engine\/crates\/(server|browser|work|session|chat|files|term|store)\//.test(path)) return ['engine', 'connect'];
    return ['engine'];
  }
  if (/^apps\/desktop\/test\/phone-(connect|client)(\/|\.cjs$)/.test(path) || path === 'scripts/phone-connect-test.mjs') return ['connect'];
  if (path.startsWith('apps/desktop/src/connect/')) return contracts;
  if (/^apps\/desktop\/src\/(artefacts|backend-client|code)\//.test(path)) return ['desktop', 'engine'];
  if (path === 'apps/desktop/package.json' || path === 'apps/renderer/package.json') return workspace;
  if (path.startsWith('apps/desktop/')) return ['desktop'];
  if (/\.(spec|test)\.[cm]?[jt]s$/.test(path)
    || /^apps\/renderer\/(preview\/|capture\/|public\/connect\/|test-setup\.ts|tsconfig\.(spec|app)\.json)/.test(path)
    || /^apps\/renderer\/src\/(index\.html|main\.ts|app\/(app\.(config|component)\.ts|testing\/|workbench\/|code\/))/.test(path)) return ['desktop'];
  if (/^apps\/renderer\/src\/app\/(backend\/http|session-chat)\//.test(path) || path.startsWith('packages/shared/')) return workspace;
  if (path.startsWith('apps/renderer/') || path === 'elevenex-logo.svg'
    || /^scripts\/(desktop-shell|desktop-icons|desktop-icons-render|phone)\.(mjs|cjs)$/.test(path)) return web;
  if (path.startsWith('apps/browser-host/') || path.startsWith('packages/browser-')) return ['desktop', 'connect'];
  if (/^scripts\/(engine-test\.mjs|browser-runtime\.json)$/.test(path)) return ['desktop', 'engine'];
  if (path.startsWith('scripts/') || path.startsWith('packages/artefact-preview/')) return ['desktop'];
  if (/^(package\.json|pnpm-|patches\/|tsconfig\.|\.npmrc|\.gitattributes)/.test(path)) return workspace;
  if (/^(\.vscode\/|test\/|LICENSE$|\.gitignore$|.*\.md$|.*\.zip$)/.test(path)) return [];
  return checks; // New project roots must be classified before narrowing.
}

// The second tree is the exact merge checkout we test. Split renames into a
// deletion and an addition so both owners see them. Raw records include file
// mode and both object IDs. No API paging, path filters or previous-push diff.
function changes(base, head) {
  if (![base, head].every(sha => /^[0-9a-f]{40}$/.test(sha))) throw new Error('Expected two commit IDs');
  const bytes = execFileSync('git', ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', base, head, '--'],
    { maxBuffer: 64 * 1024 * 1024 });
  const fields = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw new Error('Incomplete Git diff');
  const records = [];
  for (let i = 0; i < fields.length; i += 2) records.push({ path: fields[i + 1], change: fields[i] });
  return records;
}

function plan(base, records, previous = {}) {
  const inputs = {};
  for (const { path, change } of records) {
    for (const name of affected(path)) {
      inputs[name] ??= createHash('sha256').update(base);
      inputs[name].update(change).update('\0').update(path).update('\0');
    }
  }
  const digests = Object.fromEntries(Object.entries(inputs).map(([name, hash]) => [name, hash.digest('hex')]));
  const run = Object.fromEntries(checks.map(name => [name, !!digests[name] && previous?.[name] !== digests[name]]));
  run.integration = integration.some(name => run[name]);
  return { digests, run };
}

function passed(needs) {
  const { result, outputs } = needs.plan;
  if (result !== 'success') throw new Error('Planning failed or was cancelled');
  for (const name of integration) {
    if (!['true', 'false'].includes(outputs[name])) throw new Error('Missing plan for ' + name);
  }
  const expectedIntegration = integration.some(name => outputs[name] === 'true');
  if (String(expectedIntegration) !== outputs.integration) throw new Error('Incomplete integration plan');
  for (const name of ['desktop', 'integration', 'mac']) {
    const expected = { true: 'success', false: 'skipped' }[outputs[name]];
    if (!expected || needs[name]?.result !== expected) throw new Error('Unexpected result for ' + name);
  }
  return JSON.parse(outputs.digests);
}

const file = 'artifacts/pr-inputs.json';
if (require.main === module) {
  if (process.argv[2] === 'gate') {
    const digests = passed(JSON.parse(process.env.NEEDS));
    mkdirSync('artifacts', { recursive: true });
    writeFileSync(file, JSON.stringify(digests));
  } else {
    let previous;
    if (process.env.RESTORED === 'true') {
      try { previous = JSON.parse(readFileSync(file, 'utf8')); }
      catch { console.warn('Unreadable previous result. Checking all affected inputs.'); }
    }
    const [base, head] = process.argv.slice(2);
    const records = changes(base, head);
    const { digests, run } = plan(base, records, previous);
    console.log(records.length, 'changed paths', run);
    if (process.env.GITHUB_OUTPUT) {
      for (const [name, value] of Object.entries({ ...run, digests })) {
        appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + JSON.stringify(value) + '\n');
      }
    }
  }
}
module.exports = { affected, changes, plan, passed };
