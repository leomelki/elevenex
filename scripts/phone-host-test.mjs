// An offline, disposable real-engine trial. Use the same compilers, test engine,
// browser host and Node test runner as the desktop. No sign-in or live agent.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { bundle, compilePackages } from '../apps/browser-host/build.mjs';
import { phoneTestArgs } from './phone-test-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = join(root, 'apps/desktop');
const engine = join(root, 'apps/engine');
const browser = join(root, 'apps/browser-host');
const compiler = createRequire(join(desktop, 'package.json')).resolve('typescript/bin/tsc');

async function run(command, args, cwd, env = process.env, output) {
  const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', output ? 'pipe' : 'inherit', 'inherit'] });
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  if (output) {
    for await (const line of createInterface(child.stdout)) output(line);
  }
  if (await result !== 0) throw new Error('The phone host trial failed.');
}

compilePackages();
await run(process.execPath, [compiler, '-p', join(root, 'packages/artefact-preview/tsconfig.json')], root);
await run(process.execPath, [compiler, '-p', join(desktop, 'tsconfig.json')], root);
await bundle(join(browser, 'src/main.ts'), join(browser, 'dist/main.cjs'));
await run(process.execPath, await phoneTestArgs(desktop), root);

// Cargo may need the installed toolchain's environment. Keep it separate from
// the temporary OS profile in which the test engine and shell actually run.
let executable;
const cargoBin = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin');
const linker = process.env.ELEVENEX_LLVM_MINGW;
const path = [cargoBin, ...(linker ? [join(linker, 'bin')] : []), process.env.PATH].join(delimiter);
await run('cargo', ['test', '--locked', '--offline', '-p', 'server', '--test', 'api',
  '--no-run', '--message-format=json-render-diagnostics'], engine,
{ ...process.env, PATH: path }, line => {
  const message = JSON.parse(line);
  if (message.reason === 'compiler-artifact' && message.target.name === 'api' && message.executable)
    executable = message.executable;
});
if (!executable) throw new Error('Missing engine API test program.');

const folder = await mkdtemp(join(tmpdir(), 'elevenex-phone-trial-'));
try {
  const profile = join(folder, 'home');
  await mkdir(profile);
  const env = {
    PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile, XDG_CONFIG_HOME: profile,
    TEMP: folder, TMP: folder, TMPDIR: folder, SHELL: '/bin/sh', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(folder, 'empty.gitconfig'), GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'LANG'])
    if (process.env[key]) env[key] = process.env[key];
  let passed = false;
  await run(executable, ['--ignored', '--exact', 'desktop::paired_phone', '--nocapture'], folder, env, line => {
    console.log(line);
    if (line.includes('test result: ok. 1 passed')) passed = true;
  });
  if (!passed) throw new Error('The engine trial did not run.');
} finally {
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
