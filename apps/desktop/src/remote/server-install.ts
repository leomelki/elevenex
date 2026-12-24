import { writeFile, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { downloadBackend, ReleaseHttpError, type DownloadProgress } from '../backend/download';
import { extractBackend } from '../backend/archive';
import { backendRelease, type BackendRelease } from '../backend/release';

/** Runs on the SSH host with the same HTTPS and archive validators as the client. */
export async function installFromServer(
  destination: string, release: BackendRelease, signal: AbortSignal,
  progress: (value: DownloadProgress) => void,
  download: typeof downloadBackend = downloadBackend, idleTimeout = 45_000,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted();
    const stage = await mkdtemp(join(destination, '.download-'));
    try {
      // Slow downloads continue; one that delivers nothing cannot postpone the
      // choice to upload from the desktop.
      const deadline = new AbortController();
      const idle = setTimeout(() => deadline.abort(new DOMException('Download stalled', 'TimeoutError')), idleTimeout);
      const attemptSignal = AbortSignal.any([signal, deadline.signal]);
      const archive = join(stage, 'archive.tar.gz');
      let received = 0;
      const digest = await download(release, archive, attemptSignal, value => {
        idle.refresh();
        received = value.receivedBytes;
        progress(value);
      }).catch((error: unknown) => {
        signal.throwIfAborted();
        // A host that received no bytes within one attempt, or was denied
        // access to the release, fails at once so the person can choose.
        if ((deadline.signal.aborted && received === 0)
          || (error instanceof ReleaseHttpError && [401, 403, 404, 407, 410].includes(error.status))) throw error;
        if (attempt === 2) throw new Error('Server download failed after three attempts', { cause: error });
      }).finally(() => clearTimeout(idle));
      if (digest !== undefined) {
        // A verified archive with invalid contents will fail the same way on
        // every retry. Let the caller report it after cleanup.
        await extractBackend(archive, stage, attemptSignal);
        attemptSignal.throwIfAborted();
        await rename(join(stage, 'backend'), join(destination, 'backend'));
        await writeFile(join(destination, 'installation.sha256'), digest, { mode: 0o600 });
        return;
      }
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
    await delay(1000 * 2 ** attempt, undefined, { signal });
  }
}

if (require.main === module) {
  const [, , destination, platform, arch, version, tag, nonce] = process.argv;
  if (!destination || !nonce || !/^[a-f0-9]{32}$/.test(nonce)) process.exitCode = 1;
  else {
    const lifetime = new AbortController();
    const stop = () => lifetime.abort();
    process.once('SIGTERM', stop); process.once('SIGHUP', stop); process.once('SIGINT', stop);
    void Promise.resolve().then(() => installFromServer(destination, backendRelease({ version, tag }, platform ?? '', arch ?? ''), lifetime.signal,
      value => process.stdout.write(`EX11:${nonce}:download-progress:${value.receivedBytes}:${value.totalBytes ?? ''}\n`),
    )).catch(() => { process.exitCode = 1; }).finally(() => {
      process.removeListener('SIGTERM', stop); process.removeListener('SIGHUP', stop); process.removeListener('SIGINT', stop);
    });
  }
}
