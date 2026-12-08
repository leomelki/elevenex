import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Keep SSH runtime compatibility independent of the developer's Node major.
// Node 24's official Linux binaries target glibc 2.28 on x64 and arm64.
export const linuxRuntimeNodeVersion = '24.22.3';
// Published in https://nodejs.org/dist/v24.22.3/SHASUMS256.txt.
const nodeArchiveHashes = {
  arm64: '6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c',
  x64: '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb',
};

/** --linux selects the SSH backend target, never the local Electron platform. */
export function developmentLinuxArchitecture(args) {
  if (args.length === 0) return undefined;
  if (!args.includes('--linux') || args.some(arg => !['--linux', '--arm64', '--x64'].includes(arg))
    || new Set(args).size !== args.length || (args.includes('--arm64') && args.includes('--x64'))) {
    throw new Error('Use pnpm desktop:dev [--linux [--arm64 | --x64]]');
  }
  return args.includes('--x64') ? 'x64' : 'arm64';
}

/** Send only manifests and runtime inputs to Docker; never mount checkout dependencies. */
export async function buildLinuxDevelopmentRuntime(root, version, architecture, runCommand) {
  if (!['arm64', 'x64'].includes(architecture) || !/^[a-f0-9]{40}$/.test(version)) {
    throw new Error('Invalid Linux development build target or revision');
  }
  const staging = join(root, 'apps/desktop/.stage');
  await mkdir(staging, { recursive: true });
  const context = await mkdtemp(join(staging, 'linux-build-'));
  const copy = async (source, destination) => {
    await mkdir(dirname(join(context, destination)), { recursive: true });
    await cp(join(root, source), join(context, destination), { recursive: true, dereference: true });
  };
  try {
    for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) await copy(file, `manifests/${file}`);
    const { packageManager, pnpm } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    for (const patch of Object.values(pnpm?.patchedDependencies ?? {})) {
      await copy(patch, join('manifests', patch));
    }
    await copy('apps/backend/package.json', 'manifests/apps/backend/package.json');
    await copy('scripts/install-runtime-ffmpeg.cjs', 'manifests/scripts/install-runtime-ffmpeg.cjs');
    // JS is already bundled on the host. Installing the entire backend again
    // would also download unused agent CLIs and image/ML dependencies.
    const backendManifest = JSON.parse(await readFile(join(root, 'apps/backend/package.json'), 'utf8'));
    const browserRuntime = typeof backendManifest.dependencies['patchright-core'] === 'string';
    const runtimeDependencies = ['better-sqlite3', 'node-pty', '@vscode/ripgrep', 'onnxruntime-node',
      ...(browserRuntime ? ['patchright-core', 'ffmpeg-static',
        ...(typeof backendManifest.dependencies['patchright'] === 'string' ? ['patchright'] : [])] : [])];
    const dependencies = Object.fromEntries(runtimeDependencies.map(name => {
      const specifier = backendManifest.dependencies[name];
      if (typeof specifier !== 'string') throw new Error(`Missing backend runtime dependency: ${name}`);
      return [name, specifier];
    }));
    await writeFile(join(context, 'manifests/apps/backend/package.json'), `${JSON.stringify({ name: backendManifest.name, private: true, dependencies })}\n`);
    // pnpm 8's generated v6 lockfile has a fixed importer indentation. Retain
    // the original dependency entries and entire package graph verbatim: a new
    // resolution here could silently upgrade transitive runtime dependencies.
    const lockfile = (await readFile(join(root, 'pnpm-lock.yaml'), 'utf8')).replaceAll('\r\n', '\n');
    const importer = /^ {2}apps\/backend:\n(?: {4,}.*\n|\n)*/m.exec(lockfile)?.[0];
    if (!/^lockfileVersion: '6\.0'$/m.test(lockfile) || !importer) throw new Error('Expected the pinned pnpm 8 lockfile format');
    const entries = runtimeDependencies.map(name => {
      const entry = new RegExp(`^      (?:${name}|'${name}'):\\n(?: {8,}.*\\n)+`, 'm').exec(importer)?.[0];
      if (!entry) throw new Error(`Missing locked runtime dependency: ${name}`);
      return entry;
    });
    await writeFile(join(context, 'manifests/pnpm-lock.yaml'), lockfile.replace(importer, `  apps/backend:\n    dependencies:\n${entries.join('')}\n`));
    if (!/^pnpm@\d+\.\d+\.\d+$/.test(packageManager)) throw new Error('Expected an exact pnpm version in packageManager');
    for (const file of [
      'apps/backend/bundle', 'apps/backend/drizzle', 'apps/backend/bin', 'apps/frontend/proxy.conf.json',
      'scripts/desktop-backend-runtime.mjs', 'scripts/desktop-backend-smoke.mjs', 'scripts/desktop-backend-compatibility.mjs',
      'scripts/desktop-backend-linux.mjs',
      'scripts/stage-electron-backend.js', 'scripts/rebuild-electron-backend-natives.js',
      // Runtime assembly uses this utility for both core and browser backends.
      // Playwright does not imply that legacy VS Code assets exist in the checkout.
      'scripts/archive-electron-backend.js', 'scripts/runtime-stage-utils.js', 'scripts/desktop-runtime-components.cjs',
      ...(browserRuntime ? ['scripts/third-party/patchright/LICENSE', 'scripts/third-party/patchright/NOTICE'] : []),
      'apps/backend/node_modules/@openai/codex-sdk/package.json', 'apps/backend/node_modules/@openai/codex-sdk/dist',
      'apps/backend/node_modules/@openai/codex-sdk/LICENSE', 'apps/backend/node_modules/@anthropic-ai/claude-agent-sdk/package.json',
    ]) await copy(file, `runtime/${file}`);
    // Windows checkouts can contain CRLF, which breaks POSIX shebangs and shell syntax.
    for (const file of [
      'apps/backend/bin/plannotator-wrapper.sh',
      ...['bashrc', 'integration.fish', 'zshenv', 'zshrc'].map(name => `apps/backend/bundle/shell-integration/scripts/${name}`),
    ]) {
      const path = join(context, 'runtime', file);
      const script = await readFile(path, 'utf8');
      await writeFile(path, script.replaceAll('\r\n', '\n'));
    }
    await copy('scripts/desktop-backend-linux.Dockerfile', 'Dockerfile');
    const cacheArgs = [];
    const cacheDirectory = process.env.ELEVENEX_LINUX_BUILDX_CACHE;
    if (cacheDirectory) {
      const restored = await readFile(join(cacheDirectory, 'index.json')).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (restored) cacheArgs.push('--cache-from', `type=local,src=${cacheDirectory}`);
      else cacheArgs.push('--cache-to', `type=local,dest=${cacheDirectory},mode=max,ignore-error=true`);
    }
    console.log(`Building the SSH Linux ${architecture} runtime with Docker…`);
    try {
      await runCommand('docker', ['buildx', 'build', '--progress', 'plain', '--platform', `linux/${architecture === 'x64' ? 'amd64' : architecture}`,
        ...cacheArgs,
        '--build-arg', `NODE_VERSION=${linuxRuntimeNodeVersion}`,
        '--build-arg', `NODE_ARCH=${architecture}`,
        '--build-arg', `NODE_ARCHIVE_SHA256=${nodeArchiveHashes[architecture]}`,
        '--build-arg', `LINUX_BUILD_IMAGE=quay.io/pypa/manylinux_2_28_${architecture === 'x64' ? 'x86_64' : 'aarch64'}`,
        '--build-arg', `PNPM_VERSION=${packageManager.slice(5)}`,
        ...(process.env.ELEVENEX_RUNTIME_RELEASE_TAG ? ['--build-arg', `RUNTIME_RELEASE_TAG=${process.env.ELEVENEX_RUNTIME_RELEASE_TAG}`] : []),
        '--build-arg', `DEVELOPMENT_VERSION=${version}`, '--output', 'type=local,dest=output', '.'], context);
    } catch (error) {
      throw new Error(`Linux runtime build failed. Ensure Docker with Buildx (Docker Desktop or OrbStack on macOS) is running with Linux ${architecture} support; see Docker output above.`, { cause: error });
    }
    const archiveName = `elevenex-backend-linux-${architecture}.tar.gz`;
    const output = join(root, 'dist-runtime');
    await mkdir(output, { recursive: true });
    const archives = [archiveName, ...(process.env.ELEVENEX_RUNTIME_RELEASE_TAG
      ? ['ffmpeg', 'onnx'].map(name => `elevenex-${name}-linux-${architecture}.tar.gz`) : [])];
    for (const file of archives.flatMap(name => [name, `${name}.sha256`]))
      await rename(join(context, 'output', file), join(output, file));
    return join(output, archiveName);
  } finally {
    await rm(context, { recursive: true, force: true, maxRetries: 3 });
  }
}
