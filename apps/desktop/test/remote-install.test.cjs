const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { promisify } = require('node:util');
const { gzipSync } = require('node:zlib');
const { setImmediate } = require('node:timers');
const { setTimeout: delay } = require('node:timers/promises');
const { connectRemote } = require('../dist/remote/bootstrap');
const { EngineFiles } = require('../dist/remote/engine-files');
const { posixInstaller, windowsInstaller } = require('../dist/remote/install');
const { engineFile, engineId, releasedEngines } = require('../dist/remote/release');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const host = { id: 'x', name: 'x', host: 'x' };
const nonce = 'c'.repeat(32), namespace = randomBytes(16).toString('hex');
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'ex-install-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

/** An SSH connection that ends in a shell of this computer. */
const shell = (command, args, env) => async () => {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let diagnostics = '';
  child.stderr.on('data', text => { diagnostics += text; });
  const exited = new Promise(resolve => child.once('close', resolve));
  return { child, exited, diagnostics: () => diagnostics, stop: async () => { child.stdin.destroy(); child.kill('SIGKILL'); await exited; } };
};

const program = `#!/bin/sh
case "$1" in version) echo '{}'; exit 0;; esac
node=${JSON.stringify(process.execPath)}
printf '%s\\n' "$*" >> "$HOME/started"
exec "$node" -e '
  const { bridge } = require(process.argv[1]);
  process.stdin.once("end", () => process.exit(0));
  bridge(process.stdin, process.stdout, () => undefined).news({ news: "ready", protocol: 1, version: "a".repeat(40), background: false });
' ${JSON.stringify(require.resolve('./bridge-fixture.cjs'))}
`;

for (const way of ['upload', 'download', 'damaged']) test(`a server without the engine gets it: ${way}`, { skip: process.platform === 'win32' && 'needs a Unix system', timeout: 20000 }, async t => {
  const root = await temporary(t), home = join(root, 'home'), bin = join(root, 'bin');
  await mkdir(home); await mkdir(bin);
  const packed = gzipSync(program), path = join(root, 'engine.gz');
  // As long as it should be, because the server waits for every byte.
  await writeFile(path, way === 'damaged' ? Buffer.from(packed).fill(0, 20, 30) : packed);
  // The server has the file from "the internet", or something else from there.
  await writeFile(join(bin, 'curl'), `#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\n${way === 'download' ? `cp '${path}' "$2"` : 'echo "<html>" > "$2"'}\n`);
  await chmod(join(bin, 'curl'), 0o755);
  const target = `${process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch}`, stages = [];
  const file = { digest: sha(program), packed: sha(packed), bytes: packed.length, built: 1790000000, url: 'https://github.com/x', path };
  const connect = () => {
    const { command } = posixInstaller(nonce, 'bridge');
    return connectRemote({
      host, helper: '', interactive: false, ask: async () => null, signal: AbortSignal.timeout(15000),
      engines: async asked => asked === target ? file : undefined, files: { path: async () => path },
      progress: stage => { if (stages.at(-1) !== stage) stages.push(stage); },
      spawn: shell('/bin/sh', ['-c', command], { ...process.env, HOME: home, PATH: bin + ':' + process.env.PATH }),
      localNetworkBlocked: async () => undefined,
    });
  };
  const engines = join(home, '.elevenex/server/engines');
  if (way === 'damaged') {
    await assert.rejects(connect(), error => error.failure.stage === 'installation' && error.failure.transient);
    assert.deepEqual(await readdir(engines), [], 'half an engine is not left behind');
    return;
  }
  // Two desktops at once, and one later.
  const both = await Promise.all([connect(), connect()]);
  await Promise.all(both.map(transport => transport.close()));
  assert.ok(stages.includes('installation') && stages.includes('upload') === (way === 'upload'), stages.join());
  stages.length = 0;
  const transport = await connect();
  assert.equal(transport.version, 'a'.repeat(40));
  await transport.ping(AbortSignal.timeout(2000));
  await transport.close();
  assert.deepEqual(stages, ['discovery', 'runtime']);
  assert.deepEqual(await readdir(engines), [engineId(file)]);
  assert.deepEqual(await readdir(join(engines, engineId(file))), ['elevenex-engine']);
  assert.equal((await readFile(join(home, 'started'), 'utf8')).trim(), Array(3).fill('bridge --prefer-update').join('\n'));
});

test('Windows PowerShell brings the engine and hands the connection over', { skip: process.platform !== 'win32' && 'needs Windows', timeout: 60000 }, async t => {
  const root = await temporary(t), folder = join(process.env.LOCALAPPDATA, 'Elevenex/server-dev', namespace);
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const { command, payload } = windowsInstaller(nonce, 'bridge', namespace);
  const run = async (source, damage = false) => {
    const packed = gzipSync(source, { level: 1 });
    const file = { digest: sha(source), packed: sha(packed), bytes: packed.length, built: 1790000000 };
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
    t.after(() => child.kill());
    let heard = '';
    child.stdin.on('error', () => undefined);
    child.stdin.write(payload);
    child.stdout.on('data', text => {
      const before = heard; heard += text;
      const said = word => !before.includes(word) && heard.includes(word);
      if (said(':platform:')) child.stdin.write(`${engineId(file)} ${file.packed} ${file.digest} ${file.bytes} -\n`);
      if (said(':upload')) child.stdin.write(damage ? Buffer.alloc(packed.length) : packed);
      if (said(':ready')) child.stdin.end(Buffer.from([0, 255, 10]));
    });
    child.stderr.on('data', text => { heard += text; });
    await new Promise(resolve => child.once('close', resolve));
    return heard;
  };
  const whoami = await readFile(join(process.env.SystemRoot, 'System32/whoami.exe'));
  assert.match(await run(whoami, true), /failed:damaged/);
  assert.deepEqual(await readdir(join(folder, 'engines')), []);
  // Distinguish an executable that exits with an error from a native launch failure.
  assert.match(await run(whoami), /install[^]*failed:run\s/);
  assert.match(await run(Buffer.from('invalid executable')), /install[^]*failed:run:[1-9]\d*/);
  assert.deepEqual(await readdir(join(folder, 'engines')), []);
  // Use Node as the engine, with scripts named after the two subcommands.
  await writeFile(join(root, 'version'), 'console.log("version probe")');
  await writeFile(join(root, 'bridge'), 'process.stdin.once("data", bytes => console.log(bytes.toString("hex")))');
  const node = await readFile(process.execPath);
  const installed = await run(node);
  assert.match(installed, /:install[^]*:ready\s+00ff0a/);
  assert.doesNotMatch(installed, /version probe/);
  const cached = await run(node);
  assert.match(cached, /:ready\s+00ff0a/);
  assert.doesNotMatch(cached, /:upload|:install/);
});

test('Windows launch errors identify policy blocks on new and cached engines without leaking stderr', async () => {
  const failed = (word, cached = false, platform = 'windows-x64') => connectRemote({
    host, helper: '', remoteShell: platform.startsWith('windows') ? 'windows' : 'posix',
    signal: AbortSignal.timeout(5000), interactive: false, ask: async () => null, progress: () => undefined,
    engines: async () => ({ digest: 'a'.repeat(64), packed: 'b'.repeat(64), bytes: 42, built: 1 }),
    files: { path: async () => '' },
    spawn: async () => {
      const child = { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: 1 };
      let diagnostics = 'private account path\n';
      const exited = new Promise(resolve => {
        child.stdin.once('data', payload => {
          const mark = /ELX:[a-f0-9]{32}:/.exec(payload.toString())[0];
          setImmediate(() => {
            child.stdout.write(`${mark}platform:${platform}\n`);
            if (cached) diagnostics += mark + word + '\r\n';
            child.stdout.end(mark + (cached ? 'ready' : word) + '\n');
            setImmediate(resolve);
          });
        });
      });
      return { child, exited, diagnostics: () => diagnostics, stop: async () => undefined };
    },
  });
  for (const [code, cached] of [[4551, false], [4580, true]]) {
    await assert.rejects(failed(`failed:run:${code}`, cached), error => {
      assert.equal(error.failure.transient, false);
      assert.equal(error.failure.action, 'install-prerequisites');
      assert.ok(error.message.includes(String(code)));
      assert.match(error.message, /Smart App Control.*signed Elevenex/);
      assert.doesNotMatch(error.message, /noexec|private account/);
      return true;
    });
  }
  for (const cached of [false, true]) {
    await assert.rejects(failed('failed:run:4551:sac', cached), error => {
      assert.equal(error.failure.action, 'review-smart-app-control');
      assert.equal(error.failure.transient, false);
      assert.match(error.message, /Smart App Control blocked Elevenex.*4551/);
      assert.doesNotMatch(error.message, /private account/);
      return true;
    });
  }
  await assert.rejects(failed('failed:run:193'), /Windows could not run.*193/);
  await assert.rejects(failed('failed:run'), /Windows could not run/);
  await assert.rejects(failed('failed:run', false, 'linux-arm64'), /noexec/);
});

test('Windows PowerShell accepts the whole installer', { skip: process.platform !== 'win32' && 'needs Windows' }, async () => {
  const { payload } = windowsInstaller(nonce, 'bridge', namespace);
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$errors=$null; [void][Management.Automation.Language.Parser]::ParseInput($env:SCRIPT,[ref]$null,[ref]$errors); $errors.Count'],
  { env: { ...process.env, SCRIPT: payload.toString() } });
  assert.equal(stdout.trim(), '0');
});

test('both SSH installers prefer an automatic update on releases and keep development isolated', () => {
  for (const installer of [posixInstaller, windowsInstaller]) {
    assert.match(installer(nonce, 'bridge').payload.toString(), /bridge --prefer-update/);
    assert.match(installer(nonce, 'bridge', namespace).payload.toString(), /bridge --exact/);
    assert.doesNotMatch(installer(nonce, 'connect enroll --from-desktop').payload.toString(), /--prefer-update/);
  }
});

test('the commands mean nothing to a shell that is not the right one', () => {
  const posix = posixInstaller(nonce, 'bridge', namespace), windows = windowsInstaller(nonce, 'bridge', namespace);
  // cmd acts on these outside double quotes, before it finds out that there is no `sh`.
  assert.doesNotMatch(posix.command.replace(/"[^"]*"/g, ''), /[<>|&%^\r\n]/);
  assert.match(windows.command, /^[\w. -]+ [\w+/=]+$/);
  assert.ok(windows.command.length < 8000, 'cmd takes no more');
  assert.equal(posix.payload.indexOf(10), posix.payload.length - 1, 'one line, which `read` takes and nothing behind it');
  for (const bad of ['', '../x', 'D'.repeat(32)]) assert.throws(() => posixInstaller(nonce, 'bridge', bad));
});

test('the kind of shell is found out from its answer, also in other languages', async () => {
  const connect = answers => {
    const tried = [];
    const spawnAs = async (_host, command) => {
      const kind = command.startsWith('sh ') ? 'posix' : 'windows', { code, stderr = '', stdout = '' } = answers[kind];
      tried.push(kind);
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), exitCode: code });
      child.stdin.resume(); child.stdout.end(stdout.replaceAll('NONCE', /ELX:([a-f0-9]{32}):/.exec(command)?.[1] ?? ''));
      return { child, exited: Promise.resolve(), diagnostics: () => stderr, stop: async () => undefined };
    };
    return [tried, connectRemote({ host, helper: '', interactive: false, ask: async () => null, signal: AbortSignal.timeout(5000), engines: async () => undefined,
      files: { path: async () => '' }, progress: () => undefined, spawn: spawnAs, localNetworkBlocked: async () => undefined })];
  };
  const denied = { code: 255, stderr: 'Permission denied (publickey).' };
  for (const stderr of ["'sh' is not recognized as an internal or external command", "« sh » n’est pas reconnu en tant que commande interne", 'sh : Die Benennung "sh" wurde nicht als Name eines Cmdlet']) {
    const [tried, connecting] = connect({ posix: { code: 1, stderr }, windows: denied });
    await assert.rejects(connecting, /authentication/);
    assert.deepEqual(tried, ['posix', 'windows'], stderr);
  }
  const [tried, connecting] = connect({ posix: denied, windows: denied });
  await assert.rejects(connecting); assert.deepEqual(tried, ['posix'], 'nobody signs in twice');
  const [, neither] = connect({ posix: { code: 127 }, windows: { code: 127 } });
  await assert.rejects(neither, /POSIX shell/);
});

test('an app brings exactly the engines it was built with', async t => {
  const root = await temporary(t);
  const good = { digest: 'a'.repeat(64), packed: 'b'.repeat(64), bytes: 9, built: 1790000000, url: 'https://github.com/leomelki/elevenex/releases/download/runtime-x/elevenex-engine-linux-x64.gz' };
  await writeFile(join(root, 'engines.json'), JSON.stringify({ 'linux-x64': good, 'linux-arm64': { ...good, url: 'https://evil.test/x' } }));
  const find = releasedEngines(root);
  assert.deepEqual(await find('linux-x64'), good);
  assert.equal(engineId(good), '1-1790000000-aaaaaaaaaaaaaaaa');
  assert.equal(await find('toString'), undefined);
  await assert.rejects(find('linux-arm64'));
  assert.equal(await releasedEngines(join(root, 'none'))('linux-x64'), undefined);
  for (const bad of [{ digest: 'A'.repeat(64) }, { bytes: 0 }, { built: 1.5 }, { packed: undefined }]) assert.throws(() => engineFile({ ...good, ...bad }));
});

test('machines that need the same engine share its download, and only the newest is kept', async t => {
  const root = await temporary(t), folder = join(root, 'cache'), body = Buffer.from('packed engine');
  const file = { digest: 'a'.repeat(64), packed: sha(body), bytes: body.length, built: 1, url: 'https://github.com/x' };
  await mkdir(folder); await writeFile(join(folder, 'old.gz'), 'old');
  let downloads = 0, finish;
  const files = new EngineFiles(folder, async (_url, path) => { downloads++; await new Promise(resolve => { finish = resolve; }); await writeFile(path, body); });
  const leaving = new AbortController(), wait = AbortSignal.timeout(5000);
  const first = files.path(file, leaving.signal, () => undefined), second = files.path(file, wait, () => undefined);
  while (!finish) await delay(5);
  leaving.abort(new Error('left')); finish();
  await assert.rejects(first, /left/);
  assert.deepEqual(await readFile(await second), body);
  await files.path(file, wait, () => undefined);
  assert.equal(downloads, 1);
  assert.deepEqual(await readdir(folder), [file.packed + '.gz']);
  await writeFile(join(folder, file.packed + '.gz'), 'packed ENGINE');
  finish = undefined; const again = files.path(file, wait, () => undefined);
  while (!finish) await delay(5);
  finish();
  assert.deepEqual(await readFile(await again), body, 'a damaged file is fetched again');
});
