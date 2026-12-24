import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { BackendRelease } from './release';

export interface DownloadProgress {
  readonly receivedBytes: number;
  readonly totalBytes: number | null;
}

export type Fetch = typeof fetch;
export class ReleaseHttpError extends Error {
  constructor(readonly status: number) {
    super(`Backend release download failed (HTTP ${status})`);
  }
}

/** A slow connection may need many minutes; only a silent one has failed. */
const IDLE_TIMEOUT = 60_000;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const RELEASE_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);

function validateUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !RELEASE_HOSTS.has(url.hostname) || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('Backend downloads require an approved HTTPS release host');
  }
  return url;
}

/** Validate every redirect, including redirects made by the release asset CDN. */
export async function releaseResponse(url: string, signal: AbortSignal, request: Fetch = fetch): Promise<Response> {
  for (let redirects = 0; redirects <= 5; redirects++) {
    const current = validateUrl(url);
    const response = await request(current, { signal, redirect: 'manual', headers: { 'Accept-Encoding': 'identity' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('Release redirect has no destination');
      url = new URL(location, current).href;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ReleaseHttpError(response.status);
    }
    return response;
  }
  throw new Error('Too many backend release redirects');
}

export async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error('Empty response body');
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error('Response exceeds its size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function releaseChecksum(release: BackendRelease, signal: AbortSignal, request: Fetch): Promise<string> {
  const checksumResponse = await releaseResponse(`${release.url}.sha256`, signal, request);
  // Accommodate sha256sum/shasum and PowerShell's UTF-8 BOM/CRLF output.
  const checksum = (await boundedBody(checksumResponse, 4096)).toString('utf8').replace(/^\uFEFF/, '').trim();
  const match = /^([a-f0-9]{64})[ \t]+\*?([^\r\n]+)$/i.exec(checksum);
  if (!match?.[1] || match[2] !== release.archiveName) throw new Error('Invalid backend archive checksum file');
  return match[1].toLowerCase();
}

async function saveArchive(
  response: Response, expected: string, destination: string, signal: AbortSignal,
  progress: (value: DownloadProgress) => void,
): Promise<string> {
  const header = response.headers.get('content-length');
  const total = header === null ? null : Number(header);
  if (total !== null && (!Number.isSafeInteger(total) || total <= 0 || total > MAX_ARCHIVE_BYTES)) {
    await response.body?.cancel();
    throw new Error('Invalid backend archive size');
  }
  if (!response.body) throw new Error('Empty backend archive');
  const file = await open(destination, 'wx', 0o600).catch(async (error: unknown) => {
    await response.body?.cancel();
    throw error;
  });
  const hash = createHash('sha256');
  let received = 0;
  let lastProgress = 0;
  try {
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      received += chunk.length;
      if (received > MAX_ARCHIVE_BYTES || (total !== null && received > total)) throw new Error('Backend archive exceeds its size limit');
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) offset += (await file.write(chunk, offset, chunk.length - offset)).bytesWritten;
      if (Date.now() - lastProgress >= 200) {
        progress({ receivedBytes: received, totalBytes: total });
        lastProgress = Date.now();
      }
    }
    if (!received || (total !== null && received !== total)) throw new Error('Incomplete backend archive');
    signal.throwIfAborted();
    const digest = hash.digest('hex');
    if (digest !== expected) throw new Error('Backend archive checksum mismatch');
    await file.sync();
    progress({ receivedBytes: received, totalBytes: total });
    return digest;
  } finally {
    await file.close();
  }
}

export async function downloadBackend(
  release: BackendRelease, destination: string, signal: AbortSignal,
  progress: (value: DownloadProgress) => void, request: Fetch = fetch,
): Promise<string> {
  const lifetime = new AbortController();
  const downloadSignal = AbortSignal.any([signal, lifetime.signal]);
  downloadSignal.throwIfAborted();
  const idle = setTimeout(() => lifetime.abort(new DOMException('Backend download stalled', 'TimeoutError')), IDLE_TIMEOUT);
  // Overlap redirects and connection setup. The body only goes to disk
  // after receiving a valid checksum for this archive.
  const checksum = releaseChecksum(release, downloadSignal, request);
  const archive = releaseResponse(release.url, downloadSignal, request);
  try {
    const [expected, response] = await Promise.all([checksum, archive]);
    downloadSignal.throwIfAborted();
    return await saveArchive(response, expected, destination, downloadSignal, value => { idle.refresh(); progress(value); });
  } finally {
    clearTimeout(idle);
    lifetime.abort();
    // Also release a response that was already open when the checksum failed.
    void archive.then(response => response.body?.cancel()).catch(() => undefined);
  }
}

/** Components and installers pin the digest before fetching an archive. */
export async function downloadPinnedArchive(
  url: string, destination: string, expected: string, signal: AbortSignal,
  progress: (value: DownloadProgress) => void = () => undefined, request: Fetch = fetch,
): Promise<void> {
  const response = await releaseResponse(url, signal, request);
  try {
    await saveArchive(response, expected, destination, signal, progress);
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}
