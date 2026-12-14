import { stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';

function revision(file: Stats): string {
  return `${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`;
}

/** Bounded LRU of parsed transcripts; every read validates the file revision. */
export class TranscriptFileCache<T> {
  private readonly entries = new Map<
    string,
    { revision: string; bytes: number; value: T }
  >();
  private readonly inFlight = new Map<
    string,
    {
      pending: Promise<{ value: T; oversized: boolean }>;
      controller: AbortController;
      readers: number;
    }
  >();
  private bytes = 0;

  constructor(
    private readonly maxBytes = 16 * 1024 * 1024,
    private readonly maxEntries = 32,
  ) {}

  async read(
    path: string,
    load: (signal: AbortSignal) => Promise<T>,
    measureBytes?: (value: T) => number,
    copyOversized: (value: T) => T = structuredClone,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const file = await stat(path);
    signal?.throwIfAborted();
    const version = revision(file);
    const cached = this.entries.get(path);
    if (cached?.revision === version) {
      this.entries.delete(path);
      this.entries.set(path, cached);
      // Callers attach interactions and may mutate nested tool inputs. Never
      // let those mutations contaminate another session's cached transcript.
      return structuredClone(cached.value);
    }
    if (cached) this.remove(path);

    const key = JSON.stringify([path, version]);
    let flight = this.inFlight.get(key);
    if (!flight) {
      const controller = new AbortController();
      const pending = (async () => {
        const value = await load(controller.signal);
        controller.signal.throwIfAborted();
        const bytes = Math.max(file.size, measureBytes?.(value) ?? 0);
        const after = await stat(path).catch(() => null);
        controller.signal.throwIfAborted();
        // An append, rewind or replacement during the read must not populate
        // the cache with a snapshot claiming to represent the new revision.
        if (after && revision(after) === version && bytes <= this.maxBytes) {
          this.remove(path);
          this.entries.set(path, {
            revision: version,
            bytes,
            value,
          });
          this.bytes += bytes;
          while (
            this.bytes > this.maxBytes ||
            this.entries.size > this.maxEntries
          ) {
            this.remove(this.entries.keys().next().value!);
          }
        }
        return { value, oversized: bytes > this.maxBytes };
      })();
      flight = { pending, controller, readers: 0 };
      this.inFlight.set(key, flight);
    }
    flight.readers++;
    let cancel: (() => void) | undefined;
    try {
      const cancelled =
        signal &&
        new Promise<never>((_, reject) => {
          cancel = () =>
            reject(
              new DOMException('Transcript read cancelled.', 'AbortError'),
            );
          signal.addEventListener('abort', cancel, { once: true });
          if (signal.aborted) cancel();
        });
      const { value, oversized } = await (cancelled
        ? Promise.race([flight.pending, cancelled])
        : flight.pending);
      signal?.throwIfAborted();
      // An oversized result is never cached. The last reader can own it once
      // all other callers have taken isolated copies. Cloning a long Codex
      // session otherwise duplicates hundreds of MB of tool output.
      if (!oversized) return structuredClone(value);
      return flight.readers === 1 ? value : copyOversized(value);
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
      if (--flight.readers === 0) {
        this.inFlight.delete(key);
        // A recovery deadline must not interrupt a concurrent Activity view.
        if (signal?.aborted) {
          flight.controller.abort();
          // Keep the final reader's operation alive through I/O cleanup so
          // its owner cannot schedule another scan while this one unwinds.
          await flight.pending.catch(() => undefined);
        }
      }
    }
  }

  private remove(path: string): void {
    const entry = this.entries.get(path);
    if (entry) this.bytes -= entry.bytes;
    this.entries.delete(path);
  }
}
