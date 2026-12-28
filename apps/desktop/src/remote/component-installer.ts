import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, cp, lstat, mkdir, mkdtemp, opendir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { extractArchive } from '../backend/archive';
import { downloadPinnedArchive } from '../backend/download';
import { componentKey, type ComponentKind } from './component-key';

export { componentKey } from './component-key';

async function usable(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || !info.size) return false;
    await access(path, process.platform !== 'win32' && path.endsWith('/ffmpeg') ? constants.X_OK : constants.F_OK);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) return false;
    throw error;
  }
}

async function copyPinnedArchive(source: string, destination: string, expected: string, signal: AbortSignal): Promise<void> {
  const hash = createHash('sha256');
  let bytes = 0;
  await pipeline(createReadStream(source), async function* (chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      bytes += chunk.length;
      if (bytes > 1024 ** 3) throw new Error('Runtime component archive exceeds its size limit');
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if (hash.digest('hex') !== expected) throw new Error('Offline runtime component checksum mismatch');
}

/** Bundled as a standalone installer for the engine host, using the desktop's bounded archive reader. */
export async function installRuntimeComponent(
  cache: string, offlineArchives: string, url: string, key: string, digest: string, entries: readonly string[], signal: AbortSignal, kind?: ComponentKind,
  bundledRuntimes?: string,
): Promise<string> {
  const directory = join(cache, key);
  async function complete(root: string) {
    const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (!info?.isDirectory()) return false;
    return (await Promise.all(entries.map(entry => usable(join(root, entry))))).every(Boolean);
  }
  signal.throwIfAborted();
  if (await complete(directory)) return directory;
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(cache, '.install-'));
  try {
    const staged = join(stage, 'component');
    let legacy = kind
      ? await matchingLegacyComponent(cache, kind, key, signal)
        ?? (bundledRuntimes ? await matchingBundledComponent(bundledRuntimes, kind, key, signal).catch(() => undefined) : undefined)
      : undefined;
    signal.throwIfAborted();
    if (legacy && kind) {
      try {
        await copyComponent(legacy, staged, kind);
        if (!await complete(staged) || !await matchesComponent(staged, kind, key, signal))
          throw new Error('The previous runtime component changed during reuse');
      } catch {
        signal.throwIfAborted();
        await rm(staged, { recursive: true, force: true, maxRetries: 3 });
        legacy = undefined;
      }
    }
    if (!legacy) {
      const archive = join(stage, 'component.tar.gz');
      const offline = join(offlineArchives, `${digest}.tar.gz`);
      if (await usable(offline)) await copyPinnedArchive(offline, archive, digest, signal);
      else await downloadPinnedArchive(url, archive, digest, signal);
      await extractArchive(archive, stage, signal, 'component');
    }
    if (!legacy && !await complete(staged)) throw new Error('Runtime component is incomplete');
    if (kind) {
      if (!legacy && await componentKey(staged, kind, signal) !== key)
        throw new Error('Runtime component contents do not match the release');
      await writeFile(join(staged, '.component-key-v2'), key, { flag: 'wx', mode: 0o600 });
    }
    signal.throwIfAborted();
    try {
      await rename(staged, directory);
    } catch (error) {
      // Another engine process can publish the same immutable component.
      if (!await complete(directory)) throw error;
    }
    return directory;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function copyComponent(source: string, destination: string, kind: ComponentKind): Promise<void> {
  const options = { recursive: true, verbatimSymlinks: true };
  if (kind === 'ffmpeg') {
    await cp(source, destination, options);
    return;
  }
  // A combined engine has unrelated native packages in node_modules.
  const modules = join(destination, 'node_modules');
  await mkdir(modules, { recursive: true, mode: 0o700 });
  for (const name of ['onnxruntime-common', 'onnxruntime-node'])
    await cp(join(source, 'node_modules', name), join(modules, name), options);
}

async function matchingLegacyComponent(cache: string, kind: ComponentKind, key: string, signal: AbortSignal): Promise<string | undefined> {
  let scanned = 0;
  for await (const entry of await opendir(cache)) {
    signal.throwIfAborted();
    if (++scanned > 32) break;
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name) || entry.name === key) continue;
    const path = join(cache, entry.name);
    if (await usable(join(path, '.component-key-v2'))) continue;
    if (await matchesComponent(path, kind, key, signal)) return path;
  }
  return undefined;
}

async function matchingBundledComponent(runtimes: string, kind: ComponentKind, key: string, signal: AbortSignal): Promise<string | undefined> {
  const directory = await opendir(runtimes).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!directory) return undefined;
  let scanned = 0;
  let candidates = 0;
  for await (const entry of directory) {
    signal.throwIfAborted();
    if (++scanned > 64) break;
    if (!entry.isDirectory() || !/^runtime-(?:pr-[1-9]\d*-)?[a-f0-9]{40}-(?:macos|linux|windows)-(?:arm64|x64)$/.test(entry.name)) continue;
    const backend = join(runtimes, entry.name, 'backend');
    const path = kind === 'ffmpeg' ? join(backend, 'node_modules', 'ffmpeg-static') : backend;
    const probe = kind === 'ffmpeg'
      ? join(path, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
      : join(path, 'node_modules', 'onnxruntime-node', 'package.json');
    if (!await usable(probe)) continue;
    if (++candidates > 4) break;
    if (await matchesComponent(path, kind, key, signal)) return path;
  }
  return undefined;
}

async function matchesComponent(path: string, kind: ComponentKind, key: string, signal: AbortSignal): Promise<boolean> {
  const candidate = await componentKey(path, kind, signal).catch(() => undefined);
  signal.throwIfAborted();
  return candidate === key;
}
