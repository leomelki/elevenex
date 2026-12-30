import type { BackendClientError } from '@elevenex/shared';
import type { StreamLease } from './client';
import { BackendRequestError, invalidResponse } from './transport';

export interface EventFrame {
  /** What the engine wants back to go on after this event. */
  readonly id: string;
  readonly event: string;
  readonly data: string;
}

/** The engine writes one id, name and UTF-8 JSON line per event. Lines are
 * buffered across chunks, with a cap before anything is decoded or parsed. */
export async function* readEventFrames(
  body: ReadableStream<Uint8Array>, limit: number, received: () => void,
): AsyncGenerator<EventFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let partial = new Uint8Array(0);
  let partialSize = 0;
  let frameSize = 0;
  const lines: string[] = [];
  try {
    for (;;) {
      const { value: bytes, done } = await reader.read();
      if (done) return; // What was cut off in the middle of an event does not count.
      if (!bytes.byteLength) continue;
      received();
      let start = 0;
      while (start < bytes.length) {
        const newline = bytes.indexOf(10, start);
        const end = newline < 0 ? bytes.length : newline + 1;
        frameSize += end - start;
        if (frameSize > limit) throw invalidResponse();
        let segment: Uint8Array = bytes.subarray(start, newline < 0 ? end : newline);
        start = end;
        if (partialSize || newline < 0) {
          const needed = partialSize + segment.length;
          if (needed > partial.length) {
            const grown = new Uint8Array(Math.min(limit, Math.max(needed, partial.length * 2, 256)));
            grown.set(partial.subarray(0, partialSize));
            partial = grown;
          }
          partial.set(segment, partialSize);
          partialSize = needed;
          segment = partial.subarray(0, needed);
        }
        if (newline < 0) continue;
        let line: string;
        try { line = decoder.decode(segment); }
        catch { throw invalidResponse(); }
        partialSize = 0;
        if (partial.length > 64 * 1024) partial = new Uint8Array(0);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.startsWith(':')) continue;
        if (line) {
          if (lines.length === 3) throw invalidResponse();
          lines.push(line);
          continue;
        }
        frameSize = 0;
        if (!lines.length) continue;
        const [id, event, data] = lines;
        lines.length = 0;
        if (!id?.startsWith('id: ') || !event?.startsWith('event: ') || !data?.startsWith('data: '))
          throw invalidResponse();
        yield { id: id.slice(4), event: event.slice(7), data: data.slice(6) };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** What is followed, and what to do with it. */
export interface EventSubscription {
  /** Where to connect now, and the event after which to go on. */
  readonly request: () => { readonly path: string; readonly after?: string };
  /** The largest event, in bytes. */
  readonly limit: number;
  /** Apply an event. Resolves with whether something was going on. */
  readonly received: (frame: EventFrame) => boolean | Promise<boolean>;
  /** The connection was lost. Called once until the next event arrives. */
  readonly interrupted: () => unknown;
  /** Why the engine does not let us connect. */
  readonly refusal: (status: number) => string;
}

const LOST: BackendClientError = { code: 'transport', message: 'The connection was interrupted.' };

function canReconnect(error: BackendClientError): boolean {
  // A credential that ran out is replaced with the next request.
  return error.code === 'transport' || error.code === 'timeout' ||
    (error.code === 'http' && (error.status === 401 || error.status === 408 || error.status === 429 || (error.status ?? 0) >= 500));
}

/** Ends at once when the signal does. */
export function pause(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

/** Follow a stream until its lease ends, connecting again and going on where it
 * was. Resolves with an error only if trying again would not help. */
export async function followEvents(lease: StreamLease, stream: EventSubscription): Promise<BackendClientError | undefined> {
  const { signal } = lease;
  let failures = 0, lost = false;
  while (!signal.aborted) {
    const began = Date.now();
    let error = LOST;
    try {
      await connect(lease, stream, busy => { lost = false; if (busy) failures = 0; });
    } catch (issue) {
      if (issue instanceof BackendRequestError) error = issue.detail;
    }
    if (signal.aborted) return undefined;
    if (!canReconnect(error)) return error;
    if (!lost) { lost = true; await stream.interrupted(); }
    // A connection that is accepted and closes at once can still be failing.
    if (Date.now() - began >= 15_000) failures = 0;
    const ceiling = Math.min(15_000, 400 * 2 ** Math.min(failures++, 6));
    await pause(signal, Math.round(ceiling * (0.5 + Math.random() * 0.5)));
  }
  return undefined;
}

async function connect(lease: StreamLease, stream: EventSubscription, applied: (busy: boolean) => void): Promise<void> {
  const { transport, remote, scopeId } = lease;
  const connection = new AbortController();
  const signal = AbortSignal.any([lease.signal, connection.signal]);
  const { path, after } = stream.request();
  let response: Response | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  // A first event of several megabytes can take minutes on a slow link. A silent
  // connection still fails promptly, and heartbeats alone cannot hold it forever.
  const deadline = after ? undefined : setTimeout(() => connection.abort(), remote ? 180_000 : 45_000);
  const watchIdle = (ms = 40_000) => {
    clearTimeout(idle);
    idle = setTimeout(() => connection.abort(), ms);
  };
  try {
    watchIdle(remote ? 30_000 : 15_000);
    response = await transport.fetch(transport.baseUrl(scopeId, crypto.randomUUID()) + path, {
      headers: { Accept: 'text/event-stream', ...(after ? { 'Last-Event-ID': after } : {}) },
      method: 'GET', signal, referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store', credentials: 'omit',
    });
    if (signal.aborted) return;
    if (response.status !== 200)
      throw new BackendRequestError({ code: 'http', status: response.status, message: stream.refusal(response.status) });
    if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream')
      throw invalidResponse();
    watchIdle();
    for await (const frame of readEventFrames(response.body, stream.limit, watchIdle)) {
      clearTimeout(deadline);
      clearTimeout(idle);
      if (signal.aborted) return;
      const busy = await stream.received(frame);
      if (signal.aborted) return;
      applied(busy);
      watchIdle();
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(idle);
    connection.abort();
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
  }
}
