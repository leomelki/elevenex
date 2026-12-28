import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { committedAt, compileEngine, triples } from './desktop-engine.mjs';
import { muslEnvironment } from './musl.mjs';

/** Kinds of machines that a desktop can bring an engine to, and what Node and Rust call them. */
export const serverTargets = {
  'linux-x64': ['linux', 'x64'], 'linux-arm64': ['linux', 'arm64'],
  'macos-x64': ['darwin', 'x64'], 'macos-arm64': ['darwin', 'arm64'],
  'windows-x64': ['win32', 'x64'], 'windows-arm64': ['win32', 'arm64'],
};
const releases = 'https://github.com/leomelki/elevenex/releases/download';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * Build the engine for a kind of machine and pack it. Engines for Linux are built
 * on every system, those for Windows also with llvm-mingw, and those for macOS only
 * there. Returns what the desktop has to know, `EngineFile` in `apps/desktop/src/remote/release.ts`.
 */
export async function buildServerEngine(root, target, { release = false, directory = join(root, 'apps/desktop/.stage/server-engines') } = {}) {
  const program = await compileServerEngine(root, target, release, directory);
  return pack(root, target, program, release, directory);
}

async function compileServerEngine(root, target, release, directory) {
  const [platform, arch] = serverTargets[target] ?? [];
  if (!platform) throw new Error(`There are no engines for ${target}. Use ${Object.keys(serverTargets).join(', ')}.`);
  let options = {};
  if (platform === 'linux') {
    options = await muslEnvironment(join(process.env['CARGO_TARGET_DIR'] ?? join(root, 'apps/engine/target'), 'musl'), arch);
    // It travels, and it waits more than it computes.
    Object.assign(options.env, release ? { CARGO_PROFILE_RELEASE_OPT_LEVEL: 's' } : { CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_DEV_STRIP: 'symbols' });
  } else if (platform === 'win32' && process.platform !== 'win32') options = windowsEnvironment(arch);
  else if (platform !== process.platform) throw new Error(`The engine for ${target} can only be built on that system.`);
  else if (arch !== process.arch) options = { triple: triples[platform][arch] };
  if (release) options.env = { ...options.env, ...await browserHost(directory) };
  return compileEngine(root, { release, ...options });
}

async function pack(root, target, program, release, directory) {
  const bytes = await readFile(program), packed = await promisify(gzip)(bytes, { level: release ? 9 : 1 });
  const path = join(resolve(directory), `elevenex-engine-${target}.gz`);
  await mkdir(directory, { recursive: true });
  await writeFile(path + '.new', packed);
  await rename(path + '.new', path);
  return {
    digest: digest(bytes), packed: digest(packed), bytes: packed.length, path,
    built: release ? await committedAt(root) : Math.round((await stat(program)).mtimeMs / 1000),
  };
}

/** Compile for Windows on another system. `ELEVENEX_LLVM_MINGW` is where llvm-mingw was unpacked, if it is not on the PATH. */
function windowsEnvironment(arch) {
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch], triple = `${cpu}-pc-windows-gnullvm`, variable = triple.replaceAll('-', '_');
  const directory = process.env['ELEVENEX_LLVM_MINGW'], tool = name => directory ? join(directory, 'bin', name) : name;
  const clang = tool(`${cpu}-w64-mingw32-clang`);
  return { triple, env: { [`CC_${variable}`]: clang, [`AR_${variable}`]: tool('llvm-ar'), [`CARGO_TARGET_${variable.toUpperCase()}_LINKER`]: clang } };
}

/** What `browser-host.mjs` packed into the same folder, and where it will be published. */
async function browserHost(directory) {
  const name = 'elevenex-browser-host.tar.gz', tag = process.env['ELEVENEX_RELEASE_TAG'];
  const sum = await readFile(join(directory, name + '.sha256'), 'utf8').catch(() => undefined);
  if (!sum || !tag) { console.warn('Agents get no browser on servers with this engine.'); return {}; }
  return { ELEVENEX_BROWSER_HOST: `${releases}/${tag}/${name} ${sum.slice(0, 64)}` };
}

/** For the app: every engine that was built for this release, without the paths of the machine that did it. */
export async function releasedEngines(directory, tag) {
  const engines = {};
  for (const name of await readdir(directory).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const { path, ...file } = JSON.parse(await readFile(join(directory, name), 'utf8'));
    engines[basename(name, '.json')] = { ...file, url: `${releases}/${tag}/${basename(path)}` };
  }
  return engines;
}

// --release builds and packs in one go. Windows releases split these steps
// across Linux and Windows so the hashes cover the final Authenticode signature.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url)), [target, option, directory] = process.argv.slice(2);
  if (!option) {
    console.log(JSON.stringify(await buildServerEngine(root, target)));
  } else if (directory && option === '--stage-windows' && serverTargets[target]?.[0] === 'win32') {
    const program = await compileServerEngine(root, target, true, directory);
    await mkdir(directory, { recursive: true });
    await copyFile(program, join(directory, 'elevenex-engine.exe'));
  } else if (directory && (option === '--release' || option === '--pack-windows' && serverTargets[target]?.[0] === 'win32')) {
    const file = option === '--release' ? await buildServerEngine(root, target, { release: true, directory })
      : await pack(root, target, join(directory, 'elevenex-engine.exe'), true, directory);
    // Desktops on POSIX also read metadata written on Windows.
    await writeFile(join(directory, `${target}.json`), JSON.stringify({ ...file, path: basename(file.path) }));
    await writeFile(file.path + '.sha256', `${file.packed}  ${basename(file.path)}\n`);
    console.log(JSON.stringify(file));
  } else {
    throw new Error('Use: server-engine.mjs <target> [--release|--stage-windows|--pack-windows <folder>]');
  }
}
