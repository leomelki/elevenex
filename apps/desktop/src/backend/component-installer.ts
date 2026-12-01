import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { extractArchive } from './archive';
import { downloadPinnedArchive } from './download';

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
  cache: string, offlineArchives: string, url: string, key: string, digest: string, entries: readonly string[], signal: AbortSignal,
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
    const archive = join(stage, 'component.tar.gz');
    const offline = join(offlineArchives, `${digest}.tar.gz`);
    if (await usable(offline)) await copyPinnedArchive(offline, archive, digest, signal);
    else await downloadPinnedArchive(url, archive, digest, signal);
    await extractArchive(archive, stage, signal, 'component');
    if (!await complete(join(stage, 'component'))) throw new Error('Runtime component is incomplete');
    signal.throwIfAborted();
    try {
      await rename(join(stage, 'component'), directory);
    } catch (error) {
      // Another engine process can publish the same immutable component.
      if (!await complete(directory)) throw error;
    }
    return directory;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
