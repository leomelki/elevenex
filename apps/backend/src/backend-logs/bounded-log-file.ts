import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * An append-only diagnostics file that survives a backend whose stdio is
 * discarded (the desktop remote runtime ignores it). It rotates once to
 * `<file>.1` when it would exceed `maxBytes`, so disk use stays bounded at
 * about twice that size. Writes are asynchronous, serialized and best-effort:
 * a logging failure never affects the operation being logged.
 */
export class BoundedLogFile {
  private pending: Promise<void> = Promise.resolve();

  constructor(
    /** Resolved per write so a configured data root is honoured. */
    private readonly file: () => string,
    private readonly maxBytes = 1024 * 1024,
  ) {}

  append(message: string): Promise<void> {
    const line = `[${new Date().toISOString()}] ${message.replace(/\n/g, '\n  ')}\n`;
    this.pending = this.pending
      .then(() => this.write(line))
      .catch(() => undefined);
    return this.pending;
  }

  private async write(line: string): Promise<void> {
    const file = this.file();
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const size = await stat(file).then(
      (info) => info.size,
      () => 0,
    );
    if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes)
      await rename(file, `${file}.1`);
    await appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
  }
}
