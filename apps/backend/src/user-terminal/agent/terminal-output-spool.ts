import { randomUUID } from 'node:crypto';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const maxUnits = 2 * 1024 * 1024;

/** Fixed-size slots bound both temporary disk use and queued writes across the engine. */
export class TerminalOutputSpools {
  private entries = new Set<TerminalOutputSpool>();
  claim(): TerminalOutputSpool | undefined {
    if (this.entries.size >= 16) return undefined;
    const entry = new TerminalOutputSpool(() => this.entries.delete(entry));
    this.entries.add(entry);
    return entry;
  }
  async dispose(): Promise<void> {
    await Promise.all([...this.entries].map((entry) => entry.close()));
  }
}

/** Open and immediately unlink a private file. The OS reclaims even after a crash.
 * UTF-16LE preserves the terminal's cursor unit and permits bounded positioned reads. */
class TerminalOutputSpool {
  private file?: FileHandle;
  private pending: string[] = [];
  private drain?: Promise<void>;
  private closing?: Promise<void>;
  private failed = false;
  private written = 0;
  length = 0;
  constructor(private readonly release: () => void) {}

  append(text: string): void {
    if (this.failed || this.closing || this.length >= maxUnits || !text) return;
    const part = text.slice(0, maxUnits - this.length);
    this.length += part.length;
    const last = this.pending.length - 1;
    if (last >= 0 && this.pending[last].length < 8192)
      this.pending[last] += part;
    else this.pending.push(part);
    this.schedule();
  }
  private schedule(): void {
    if (!this.drain)
      this.drain = this.flush().finally(() => {
        this.drain = undefined;
        if (!this.failed && !this.closing && this.pending.length)
          this.schedule();
      });
  }
  private async flush(): Promise<void> {
    try {
      if (!this.file) {
        const path = join(tmpdir(), 'elevenex-terminal-' + randomUUID());
        this.file = await open(path, 'wx+', 0o600);
        try {
          await unlink(path);
        } catch (error) {
          await this.file.close();
          this.file = undefined;
          await unlink(path).catch(() => undefined);
          throw error;
        }
      }
      while (this.pending.length) {
        const data = Buffer.from(this.pending.join(''), 'utf16le');
        this.pending = [];
        for (let offset = 0; offset < data.length; ) {
          const { bytesWritten } = await this.file.write(
            data,
            offset,
            data.length - offset,
            this.written,
          );
          if (!bytesWritten) throw new Error('Terminal spool write stalled.');
          offset += bytesWritten;
          this.written += bytesWritten;
        }
      }
    } catch {
      this.failed = true;
      this.pending = [];
      await this.file?.close().catch(() => undefined);
      this.file = undefined;
      this.release();
    }
  }
  async read(from: number, limit: number): Promise<string | undefined> {
    while (this.drain) await this.drain;
    if (!this.file || this.closing || this.failed) return undefined;
    const data = Buffer.alloc(
      Math.max(0, Math.min(this.written - 2 * from, limit * 2)),
    );
    try {
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await this.file.read(
          data,
          offset,
          data.length - offset,
          2 * from + offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return data.toString('utf16le', 0, offset);
    } catch {
      return undefined;
    }
  }
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.pending = [];
      await this.drain;
      await this.file?.close().catch(() => undefined);
      this.file = undefined;
      this.release();
    })());
  }
}
