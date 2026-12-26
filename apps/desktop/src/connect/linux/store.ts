import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const MAX_BYTES = 256 * 1024;

/** The installer creates these directories before starting the account. Never
 * repair readable credentials or follow a replaced path on service restart. */
export class LinuxStore {
  private readonly path: string;

  constructor(private readonly directory: string) {
    this.path = join(directory, 'identity');
  }

  private async check(): Promise<void> {
    const uid = process.getuid?.();
    if (!uid || resolve(this.directory) !== this.directory) throw new Error('Expected a private user account');
    for (let path = this.directory; ; path = dirname(path)) {
      const info = await lstat(path);
      if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0) || (info.mode & 0o022) ||
          (path === this.directory && (info.uid !== uid || (info.mode & 0o777) !== 0o700)))
        throw new Error('Unsafe Connect directory');
      if (path === dirname(path)) break;
    }
  }

  private verify(info: Stats): void {
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 ||
        info.size === 0 || info.size > MAX_BYTES) throw new Error('Unsafe Connect identity');
  }

  private async existing(): Promise<boolean> {
    try { this.verify(await lstat(this.path)); return true; }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async load(): Promise<string | null> {
    await this.check();
    if (!await this.existing()) return null;
    const file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      this.verify(await file.stat());
      return await file.readFile('utf8');
    } finally { await file.close(); }
  }

  async save(value: string | null): Promise<void> {
    await this.check();
    await this.existing();
    if (value === null) return rm(this.path, { force: true });
    if (!value || Buffer.byteLength(value) > MAX_BYTES) throw new Error('Invalid Connect identity');
    const temporary = join(this.directory, '.' + randomUUID());
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(value);
        await file.sync();
        this.verify(await file.stat());
      } finally { await file.close(); }
      await rename(temporary, this.path);
    } finally { await rm(temporary, { force: true }); }
  }
}
