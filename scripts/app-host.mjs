import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sources = root => join(root, 'apps/engine/crates/apps/native');
/** Of Windows itself. */
const libraries = ['d3d11', 'd2d1', 'dxgi', 'dwmapi', 'ole32', 'oleaut32', 'windowscodecs', 'mfuuid', 'wmcodecdspuuid', 'user32', 'shell32'];

/** What is needed to compile C++ on this Windows: the compiler that also links the engine, or Microsoft's. */
async function windowsCompiler(arch) {
  const gnu = arch === 'arm64' ? 'aarch64-w64-mingw32-clang++' : 'x86_64-w64-mingw32-clang++';
  if (await run(gnu, ['--version'], { windowsHide: true }).then(() => true, () => false)) {
    return { compile: (files, target, options) => run(gnu, ['-std=c++20', '-O2', '-municode', '-static', '-s', ...['UNICODE', '_UNICODE', '_WIN32_WINNT=0x0A00'].map(name => '-D' + name),
      ...files, '-o', target, ...libraries.map(name => '-l' + name), '-lruntimeobject', '-luuid'], options) };
  }
  const vswhere = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio/Installer/vswhere.exe');
  const found = await run(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { windowsHide: true }).then(({ stdout }) => stdout.trim(), () => '');
  if (!isAbsolute(found) || /["%\r\n]/.test(found)) return null;
  const architecture = arch === process.arch ? { arm64: 'arm64', x64: 'amd64' }[arch] : { arm64: 'amd64_arm64', x64: 'arm64_amd64' }[arch], setup = join(found, 'VC/Auxiliary/Build/vcvarsall.bat');
  // Only the path that was found and a fixed word are part of this line.
  const { stdout } = await run(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"call "${setup}" ${architecture} >nul && set"`],
    { windowsVerbatimArguments: true, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
  const env = Object.fromEntries(stdout.split(/\r?\n/).filter(line => line.indexOf('=') > 0).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { compile: (files, target, options) => run('cl.exe', ['/nologo', '/std:c++20', '/permissive-', '/EHsc', '/utf-8', '/O2', '/MT', '/guard:cf', '/DUNICODE', '/D_UNICODE', '/D_WIN32_WINNT=0x0A00',
    ...files, '/Fe:' + target, '/link', '/DYNAMICBASE', '/NXCOMPAT', 'windowsapp.lib', 'advapi32.lib', ...libraries.map(name => name + '.lib')], { ...options, env }) };
}

const builders = {
  async win32(root, folder, arch) {
    const source = join(sources(root), 'windows'), compiler = await windowsCompiler(arch);
    if (!compiler) throw new Error('Showing apps of tasks needs a C++ compiler on Windows: llvm-mingw on the PATH, or Visual Studio with the Windows SDK.');
    const files = (await readdir(source)).filter(name => name.endsWith('.cpp')).map(name => join(source, name));
    // Compilers leave their other files where they run.
    await compiler.compile(files, join(folder, 'app-host.exe'), { cwd: folder, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
      .catch(error => { throw new Error('The helper that shows apps could not be built.\n' + (error.stdout || '') + (error.stderr || error.message)); });
    for (const name of await readdir(folder)) if (name !== 'app-host.exe') await rm(join(folder, name), { force: true });
  },
  async linux(root, folder) { await cp(join(sources(root), 'linux/app-host.py'), join(folder, 'app-host.py')); },
  async darwin(root, folder, arch) {
    const { buildMacAppDisplay } = createRequire(import.meta.url)('./build-task-app-macos.cjs');
    await buildMacAppDisplay({ binDirectory: folder, source: join(sources(root), 'macos'), arch });
  },
};

/**
 * The folder with what `crates/apps` starts on this system. It is built once for
 * each state of its sources, because a running program cannot be replaced.
 */
export async function buildAppHost(root, arch = process.arch) {
  const source = join(sources(root), { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]);
  const hash = createHash('sha256').update(arch);
  for (const name of (await readdir(source)).sort()) hash.update(name).update(await readFile(join(source, name)));
  const stage = join(root, 'apps/desktop/.stage/app-host'), folder = join(stage, hash.digest('hex').slice(0, 16));
  if (await access(folder).then(() => true, () => false)) return folder;
  await mkdir(stage, { recursive: true });
  const fresh = await mkdtemp(join(stage, 'new-'));
  try {
    await builders[process.platform](root, fresh, arch);
    await rename(fresh, folder).catch(async error => { if (!await access(folder).then(() => true, () => false)) throw error; });
  } finally { await rm(fresh, { recursive: true, force: true }); }
  for (const old of await readdir(stage)) if (join(stage, old) !== folder) await rm(join(stage, old), { recursive: true, force: true }).catch(() => undefined);
  return folder;
}
