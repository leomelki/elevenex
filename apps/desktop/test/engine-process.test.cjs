const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { startEngine } = require('../dist/backend/engine');
const { engineBinary } = require('../dist/backend/binary');
const { desktopProfile } = require('../dist/profile');
const { version } = require('./backend-fixtures.cjs');

/** Reads its orders like the engine does and stops when its input ends. */
const wellBehaved = `
let heard = '';
process.stdin.setEncoding('utf8').on('data', text => {
  heard += text;
  if (!heard.endsWith('\\n')) return;
  require('node:fs').writeFileSync('seen.json', JSON.stringify({ orders: JSON.parse(heard), pid: process.pid,
    args: process.argv.slice(2), env: Object.keys(process.env), values: JSON.stringify(process.env) }));
  process.stdout.write('{"port":4321,"version":"${version}"}\\nnobody reads this\\n');
}).on('end', () => process.exit(0));
`;

async function setup(t, code) {
  const root = await mkdtemp(join(tmpdir(), 'elevenex-engine-'));
  const entry = join(root, 'engine.cjs'), data = join(root, 'data');
  await writeFile(entry, code);
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, data, command: [process.execPath, entry] };
}
const signal = () => new AbortController().signal;
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('the engine gets its orders and its key where no other program can read them', async t => {
  const { command, data } = await setup(t, wellBehaved);
  process.env['ELEVENEX_TEST'] = 'private';
  process.env['ELECTRON_TEST'] = 'private';
  t.after(() => { delete process.env['ELEVENEX_TEST']; delete process.env['ELECTRON_TEST']; });
  const engine = await startEngine(command, data, signal());
  assert.equal(engine.url, 'http://127.0.0.1:4321');
  assert.equal(engine.version, version);
  const seen = JSON.parse(await readFile(join(data, 'seen.json'), 'utf8'));
  assert.deepEqual(seen.orders, { data, key: engine.key, listen: { port: 0 }, node: process.execPath });
  assert.match(engine.key, /^[a-f0-9]{64}$/);
  assert.deepEqual(seen.args, []);
  assert(!seen.values.includes(engine.key));
  assert(!seen.env.some(name => /^(ELEVENEX|ELECTRON)_/.test(name)));
  assert(alive(seen.pid));
  assert.equal(engine.stop(), engine.stop());
  await engine.stop();
  await engine.exited;
  assert(!alive(seen.pid));
});

test('a refusal to start is told in the words of the engine', async t => {
  const said = await setup(t, "console.error('INFO starting');console.error('Elevenex engine failed to start: The disk is full.');process.exit(1)");
  await assert.rejects(startEngine(said.command, said.data, signal()), { message: 'The disk is full.' });
  const mute = await setup(t, 'process.exit(3)');
  await assert.rejects(startEngine(mute.command, mute.data, signal()), { message: 'The Elevenex engine stopped while it was starting.' });
  const crash = await setup(t, "process.stderr.write('\\u001b[31mlibrary missing\\u001b[0m\\n' + 'x'.repeat(100000) + 'the end');process.exitCode = 1");
  await assert.rejects(startEngine(crash.command, crash.data, signal()), error =>
    error.message.endsWith('the end') && error.message.length < 2200 && !error.message.includes('\u001b'));
  await assert.rejects(startEngine([join(said.root, 'missing')], said.data, signal()), /ENOENT/);
});

test('something else than an engine is ended', async t => {
  for (const answer of ['hello\\n', '{"port":0,"version":"x"}\\n', 'x'.repeat(5000)]) {
    const { command, data } = await setup(t, `require('node:fs').writeFileSync('pid', String(process.pid));
      process.stdout.write('${answer}'); process.stdin.resume().on('end', () => process.exit(0));`);
    await assert.rejects(startEngine(command, data, signal()));
    assert(!alive(Number(await readFile(join(data, 'pid'), 'utf8'))));
  }
});

test('a start that is called off leaves nothing behind', async t => {
  const { command, data } = await setup(t, `require('node:fs').writeFileSync('pid', String(process.pid));
    process.stdin.resume().on('end', () => process.exit(0));`);
  const controller = new AbortController();
  const starting = startEngine(command, data, controller.signal);
  starting.catch(() => undefined);
  let pid;
  while (!pid) { await delay(20); pid = Number(await readFile(join(data, 'pid'), 'utf8').catch(() => '')); }
  controller.abort();
  await assert.rejects(starting, { name: 'AbortError' });
  assert(!alive(pid));
});

test('an engine that says what it is doing may take its time to start', async t => {
  const busy = await setup(t, wellBehaved.replace("process.stdout.write('{", `const saying = setInterval(() => console.error('still at it'), 100);
  setTimeout(() => { clearInterval(saying); process.stdout.write('{`).replace("nobody reads this\\n');", "nobody reads this\\n'); }, 2500);"));
  const engine = await startEngine(busy.command, busy.data, signal(), 1000);
  assert.equal(engine.version, version);
  await engine.stop();
  const silent = await setup(t, "process.stdin.resume().on('end', () => process.exit(0))");
  await assert.rejects(startEngine(silent.command, silent.data, signal(), 1000), { message: 'The Elevenex engine did not start in time.' });
});

test('an engine that does not stop is killed', { timeout: 20_000 }, async t => {
  const { command, data } = await setup(t, wellBehaved.replace("process.exit(0)", "setInterval(() => {}, 1000)"));
  const engine = await startEngine(command, data, signal());
  const { pid } = JSON.parse(await readFile(join(data, 'seen.json'), 'utf8'));
  await engine.stop();
  assert(!alive(pid));
});

test('the engine ends with an app that crashed', async t => {
  const { command, data, root } = await setup(t, wellBehaved);
  const app = join(root, 'app.cjs');
  await writeFile(app, `require(${JSON.stringify(require.resolve('../dist/backend/engine'))})
    .startEngine(${JSON.stringify(command)}, ${JSON.stringify(data)}, new AbortController().signal).then(() => console.log('ready'));`);
  const parent = spawn(process.execPath, [app], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(resolve => parent.stdout.once('data', resolve));
  const { pid } = JSON.parse(await readFile(join(data, 'seen.json'), 'utf8'));
  assert(alive(pid));
  parent.kill('SIGKILL');
  for (const end = Date.now() + 5000; alive(pid);) { assert(Date.now() < end, 'it still runs'); await delay(20); }
});

test('an installed app starts its own engine and a development build the one that was just built', () => {
  assert.match(engineBinary(true, '/app/resources', { ELEVENEX_DESKTOP_DEV_ENGINE: '/evil' }), /resources.engine.elevenex-engine(?:\.exe)?$/);
  assert.equal(engineBinary(false, '', { ELEVENEX_DESKTOP_DEV_ENGINE: '/built' }), '/built');
  assert.throws(() => engineBinary(false, '', {}), /pnpm desktop:dev/);
});

test('unpackaged builds keep settings and data apart from the installed app', () => {
  const home = '/Users/example';
  assert.deepEqual(desktopProfile(true, home), { userDataName: 'Elevenex Desktop', root: join(home, '.elevenex/desktop') });
  assert.deepEqual(desktopProfile(false, home), { userDataName: 'Elevenex Desktop Development', root: join(home, '.elevenex/desktop-dev') });
});
