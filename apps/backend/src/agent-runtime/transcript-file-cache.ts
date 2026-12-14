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
    load: () => Promise<T>,
    measureBytes?: (value: T) => number,
    copyOversized: (value: T) => T = structuredClone,
  ): Promise<T> {
    const file = await stat(path);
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
      const pending = (async () => {
        const value = await load();
        const bytes = Math.max(file.size, measureBytes?.(value) ?? 0);
        const after = await stat(path).catch(() => null);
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
      flight = { pending, readers: 0 };
      this.inFlight.set(key, flight);
    }
    flight.readers++;
    try {
      const { value, oversized } = await flight.pending;
      // An oversized result is never cached. The last reader can own it once
      // all other callers have taken isolated copies. Cloning a long Codex
      // session otherwise duplicates hundreds of MB of tool output.
      if (!oversized) return structuredClone(value);
      return flight.readers === 1 ? value : copyOversized(value);
    } finally {
      if (--flight.readers === 0) this.inFlight.delete(key);
    }
  }

  private remove(path: string): void {
    const entry = this.entries.get(path);
    if (entry) this.bytes -= entry.bytes;
    this.entries.delete(path);
  }
}
