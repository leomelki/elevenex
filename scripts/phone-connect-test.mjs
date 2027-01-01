// Production phone bundle and host, test-only local relay and real Rust engine.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = createRequire(join(root, 'apps/desktop/package.json'));
const engine = join(root, 'apps/engine');
const windows = process.platform === 'win32';
const build = { ...process.env, NG_CLI_ANALYTICS: 'false', npm_config_offline: 'true' };
delete build.ELECTRON_RUN_AS_NODE;
delete build.ELECTRON_OVERRIDE_DIST_PATH;

// Electron's JS entry may download a missing binary. Check the locked local
// installation before even invoking the workspace phone icon compiler.
const installation = dirname(desktop.resolve('electron'));
const binary = await readFile(join(installation, 'path.txt'), 'utf8');
const electron = join(installation, 'dist', binary.trim());
await access(electron);
if ((await readFile(join(installation, 'dist/version'), 'utf8')).trim() !== desktop('electron/package.json').version)
  throw new Error('Install the locked Electron binary first.');

async function run(command, args, cwd, env, seconds, line) {
  const child = spawn(command, args, {
    cwd, env, windowsHide: true, detached: !windows, stdio: ['ignore', line ? 'pipe' : 'inherit', 'inherit'],
  });
  const done = once(child, 'close');
  let failure;
  function stop(reason) {
    if (failure) return;
    failure = new Error(reason);
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (windows) {
      const kill = spawn(join(process.env.SystemRoot, 'System32/taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      kill.on('error', () => child.kill());
      kill.on('exit', code => { if (code) child.kill(); });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
    }
  }
  const interrupt = () => stop('Interrupted phone trial.');
  const timer = setTimeout(() => stop('Timed out after ' + seconds + ' seconds.'), seconds * 1000);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    if (line) createInterface(child.stdout).on('line', text => {
      try { line(text); } catch { stop('Invalid build or test output.'); }
    });
    const [code, signal] = await done;
    if (failure) throw failure;
    if (code !== 0) throw new Error('Phone Connect trial failed (' + (signal ?? code) + ').');
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

async function compile() {
  const cargo = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin');
  const linker = process.env.ELEVENEX_LLVM_MINGW;
  const path = [cargo, ...(linker ? [join(linker, 'bin')] : []), process.env.PATH].join(delimiter);
  // When the whole engine is scheduled, use the same Cargo feature set as
  // engine-test.mjs so it can reuse the binaries built for this trial.
  const selections = process.env.ELEVENEX_COMPILE_ENGINE_SUITE === 'true'
    ? [['--workspace']]
    : [['-p', 'mobile', '--lib'], ['-p', 'server', '--test', 'api']];
  const programs = [];
  for (const selector of selections) {
    await run('cargo', ['test', '--locked', '--offline', ...selector,
      '--no-run', '--message-format=json-render-diagnostics'], engine,
    { ...build, PATH: path, CARGO_BUILD_JOBS: build.CARGO_BUILD_JOBS ?? '3' }, 1200, line => {
      const message = JSON.parse(line);
      if (message.reason === 'compiler-artifact' && message.profile.test && message.executable) {
        programs.push({ manifest: message.manifest_path, target: message.target.name, path: message.executable });
      }
    });
  }
  function executable(pkg, target) {
    const manifest = join(engine, 'crates', pkg, 'Cargo.toml');
    const matches = programs.filter(entry => entry.manifest === manifest && entry.target === target);
    if (matches.length !== 1) throw new Error(`Expected exactly one ${pkg}/${target} test executable.`);
    return matches[0].path;
  }
  return { mobile: executable('mobile', 'elevenex_mobile'), server: executable('server', 'api') };
}

// Same entry as pnpm phone:build. Build before Cargo embeds the assets.
await run(process.execPath, ['scripts/desktop-shell.mjs', 'phone-build'], root, build, 300);
await run(process.execPath, ['apps/browser-host/build.mjs'], root, build, 300);
const { mobile, server } = await compile();
const folder = await mkdtemp(join(tmpdir(), 'elevenex-connect-'));
try {
  const profile = join(folder, 'home');
  await mkdir(profile);
  await run(process.execPath, ['apps/engine/crates/connect/tests/desktop/run.mjs', '--only-bundle'],
    root, { ...build, FOLDER: folder }, 60);
  const env = {
    PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_DATA_HOME: profile,
    TEMP: folder, TMP: folder, TMPDIR: folder, SHELL: '/bin/sh',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(folder, 'empty.gitconfig'), GIT_TERMINAL_PROMPT: '0',
    PHONE_TEST_ELECTRON: electron, PHONE_TEST_MOBILE: mobile, PHONE_TEST_NODE: process.execPath,
  };
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)',
    'ProgramData', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  let passed = false;
  await run(server, ['--ignored', '--exact', 'desktop::connect_phone_client', '--nocapture'], folder, env, 180, line => {
    console.log(line);
    if (/^test result: ok\. 1 passed; 0 failed; 0 ignored;/.test(line)) passed = true;
  });
  if (!passed) throw new Error('The Connect trial did not run.');
} finally {
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
