import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, copyFile, cp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { buildAppHost } from './app-host.mjs';

const execute = promisify(execFile);
const name = process.platform === 'win32' ? 'elevenex-engine.exe' : 'elevenex-engine';
export const triples = {
  darwin: { arm64: 'aarch64-apple-darwin', x64: 'x86_64-apple-darwin' },
  linux: { arm64: 'aarch64-unknown-linux-gnu', x64: 'x86_64-unknown-linux-gnu' },
  win32: { arm64: 'aarch64-pc-windows-msvc', x64: 'x86_64-pc-windows-msvc' },
};

/** The installer of Rust changes PATH for new terminals only. */
async function findCargo() {
  const installed = join(process.env['CARGO_HOME'] ?? join(homedir(), '.cargo'), 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  for (const cargo of ['cargo', installed]) {
    try { await execute(cargo, ['--version'], { windowsHide: true }); return cargo; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new Error('Elevenex needs Rust to build its engine. Install it from https://rustup.rs and run this again.');
}

/** When the source was committed, in seconds. It says which of two engines is newer. */
export async function committedAt(root) {
  return Number((await execute('git', ['show', '-s', '--format=%ct', 'HEAD'], { cwd: root, windowsHide: true })).stdout.trim());
}

/** Compile the engine and return the path Cargo gave it. */
export async function compileEngine(root, { release = false, triple, env = {} } = {}) {
  const cargo = await findCargo();
  const sha = process.env['ELEVENEX_BACKEND_VERSION']
    ?? (await execute('git', ['rev-parse', 'HEAD'], { cwd: root, windowsHide: true })).stdout.trim();
  const name = triple?.includes('windows') ?? process.platform === 'win32' ? 'elevenex-engine.exe' : 'elevenex-engine';
  const child = spawn(cargo, ['build', '-p', 'server', '--message-format=json-render-diagnostics',
    ...(release ? ['--release'] : []), ...(triple ? ['--target', triple] : [])], {
    cwd: join(root, 'apps/engine'), stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env, ELEVENEX_ENGINE_SHA: sha, ELEVENEX_ENGINE_BUILT: String(await committedAt(root)) },
  });
  const ended = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  let executable;
  for await (const line of createInterface(child.stdout)) {
    const message = JSON.parse(line);
    if (message.reason === 'compiler-artifact' && message.executable && basename(message.executable) === name) executable = message.executable;
  }
  if (await ended !== 0 || !executable) throw new Error('The engine could not be built.');
  return executable;
}

/**
 * What the engine starts to run a task's browser when no desktop shows it. Its
 * packages must have been compiled. Without ffmpeg, which would be four fifths of
 * it: this computer gets pictures, and only a slow connection is better off with video.
 */
export async function stageBrowserHost(root, directory) {
  const { bundle, stage } = await import('../apps/browser-host/build.mjs');
  const host = join(root, 'apps/browser-host');
  await bundle(join(host, 'src/main.ts'), join(host, 'dist/main.cjs'));
  stage(directory, { ffmpeg: false });
}

/** For development, beside each engine by a link. */
export const developmentBrowserHost = root => join(root, 'apps/desktop/.stage/browser-host');

/**
 * A running program cannot be replaced on Windows, so each development build is
 * started from a folder of its own. Those nobody runs any more are deleted.
 */
export async function buildDevelopmentEngine(root) {
  const built = await compileEngine(root), { mtimeMs, size } = await stat(built);
  const stage = join(root, 'apps/desktop/.stage/engine'), version = `${Math.round(mtimeMs)}-${size}`;
  const directory = join(stage, version), engine = join(directory, name);
  await mkdir(directory, { recursive: true });
  for (const old of await readdir(stage)) {
    if (old !== version) await rm(join(stage, old), { recursive: true, force: true }).catch(() => undefined);
  }
  if (!await access(engine).then(() => true, () => false)) {
    await copyFile(built, engine + '.new', constants.COPYFILE_FICLONE);
    await rename(engine + '.new', engine);
    await symlink(developmentBrowserHost(root), join(directory, 'browser-host'), 'junction');
  }
  await linkAppHost(root, join(directory, 'app-host'));
  return engine;
}

/** Its helper changes on its own. Without a compiler for it, everything else still works. */
async function linkAppHost(root, link) {
  try {
    const folder = await buildAppHost(root);
    await rm(link, { recursive: true, force: true });
    await symlink(folder, link, 'junction');
  } catch (error) { console.warn(`Agents cannot start apps with this engine. ${error.message}`); }
}

/**
 * What electron-builder puts beside the app. `args` are its own. A release has
 * compiled the engine already: `ELEVENEX_PACKAGED_ENGINE` is that file, packed.
 */
export async function stagePackagedEngine(root, args) {
  const systems = { '--mac': 'darwin', '--linux': 'linux', '--win': 'win32' };
  if (args.some(arg => systems[arg] && systems[arg] !== process.platform))
    throw new Error('The engine is native code. Package the app on the system it is for.');
  const arch = ['arm64', 'x64'].find(arch => args.includes('--' + arch)) ?? process.arch;
  const ready = process.env['ELEVENEX_PACKAGED_ENGINE'];
  const program = await (ready ? readFile(ready).then(promisify(gunzip))
    : compileEngine(root, { release: true, ...(arch === process.arch ? {} : { triple: triples[process.platform][arch] }) }).then(path => readFile(path)));
  const directory = join(root, 'apps/desktop/.stage/packaged-engine');
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, name), program, { mode: 0o755 });
  await cp(await buildAppHost(root, arch), join(directory, 'app-host'), { recursive: true });
}

// `node scripts/desktop-engine.mjs <file.gz>` compiles the engine of a release for this system.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = resolve(process.argv[2] ?? 'elevenex-engine.gz');
  const program = await readFile(await compileEngine(fileURLToPath(new URL('../', import.meta.url)), { release: true }));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, await promisify(gzip)(program));
}
