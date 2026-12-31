// Production phone, desktop gateway and browser host. Only the compilers see
// the developer's environment. The engine and Electron start in a fresh home.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { bundle } from '../apps/browser-host/build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = createRequire(join(root, 'apps/desktop/package.json'));
const browser = join(root, 'apps/browser-host');
const engine = join(root, 'apps/engine');

async function run(command, args, cwd, env, line) {
  const child = spawn(command, args, {
    cwd, env, windowsHide: true, stdio: ['ignore', line ? 'pipe' : 'inherit', 'inherit'],
  });
  const done = once(child, 'close');
  if (line) {
    for await (const text of createInterface(child.stdout)) line(text);
  }
  const [code, signal] = await done;
  if (code !== 0) throw new Error('Phone client trial failed (' + (signal ?? code) + ').');
}

const build = { ...process.env, NG_CLI_ANALYTICS: 'false' };
delete build.ELECTRON_RUN_AS_NODE;
await run(process.execPath, ['scripts/desktop-shell.mjs', 'build'], root, build);
await bundle(join(browser, 'src/main.ts'), join(browser, 'dist/main.cjs'));

// Resolve the actual test executable, including Cargo's target triple and
// hash, before switching profiles. Never run Cargo in the disposable home.
const cargo = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin');
const linker = process.env.ELEVENEX_LLVM_MINGW;
const path = [cargo, ...(linker ? [join(linker, 'bin')] : []), process.env.PATH].join(delimiter);
let executable;
await run('cargo', ['test', '--offline', '--locked', '-p', 'server', '--test', 'api',
  '--no-run', '--message-format=json-render-diagnostics'], engine,
{ ...build, PATH: path, CARGO_BUILD_JOBS: '3' }, line => {
  const message = JSON.parse(line);
  if (message.reason === 'compiler-artifact' && message.target.name === 'api' && message.executable)
    executable = message.executable;
});
if (!executable) throw new Error('Missing engine API test program.');

const folder = await mkdtemp(join(tmpdir(), 'elevenex-phone-client-'));
try {
  const profile = join(folder, 'home');
  await mkdir(profile);
  const env = {
    PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_DATA_HOME: profile,
    TEMP: folder, TMP: folder, TMPDIR: folder, SHELL: '/bin/sh',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(folder, 'empty.gitconfig'), GIT_TERMINAL_PROMPT: '0',
    PHONE_TEST_ELECTRON: desktop('electron'),
  };
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)',
    'ProgramData', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  let passed = false;
  await run(executable, ['--ignored', '--exact', 'desktop::paired_phone_client', '--nocapture'], folder, env, line => {
    console.log(line);
    if (line.includes('test result: ok. 1 passed')) passed = true;
  });
  if (!passed) throw new Error('The paired phone client test did not run.');
} finally {
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
