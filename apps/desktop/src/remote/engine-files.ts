import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { downloadPinnedArchive, type DownloadProgress } from '../backend/download';
import type { EngineFile } from './release';

type Progress = (value: DownloadProgress) => void;

/** Engines for machines that cannot fetch them themselves. Connections that need the same one share a download. */
export class EngineFiles {
  private readonly downloads = new Map<string, Promise<string>>();
  constructor(private readonly folder: string, private readonly download: typeof downloadPinnedArchive = downloadPinnedArchive) {}

  /** The path of the packed engine on this computer. */
  async path(file: EngineFile, signal: AbortSignal, progress: Progress): Promise<string> {
    if (file.path) return file.path;
    let download = this.downloads.get(file.packed);
    if (!download) {
      // Whoever comes later sees no progress, but it is only a few seconds.
      download = this.fetch(file, progress).finally(() => this.downloads.delete(file.packed));
      this.downloads.set(file.packed, download);
    }
    download.catch(() => undefined);
    return Promise.race([download, new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })]);
  }

  private async fetch(file: EngineFile, progress: Progress): Promise<string> {
    const path = join(this.folder, file.packed + '.gz');
    if (await isWhole(path, file)) return path;
    if (!file.url) throw new Error('There is no place to get this engine from');
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    const part = `${path}.${process.pid}`;
    try {
      await rm(part, { force: true });
      await this.download(file.url, part, file.packed, AbortSignal.timeout(10 * 60_000), progress);
      await rename(part, path);
    } finally { await rm(part, { force: true }); }
    // The machines have theirs. Only this version of the app will bring one.
    for (const other of await readdir(this.folder)) if (other !== file.packed + '.gz') await rm(join(this.folder, other), { force: true }).catch(() => undefined);
    return path;
  }
}

async function isWhole(path: string, file: EngineFile): Promise<boolean> {
  if ((await stat(path).catch(() => undefined))?.size !== file.bytes) return false;
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes as Buffer);
  return hash.digest('hex') === file.packed;
}
