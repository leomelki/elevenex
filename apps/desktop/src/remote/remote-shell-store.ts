import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { RemoteHost } from '@elevenex/shared';
import { AtomicJsonFile } from '../atomic-json-file';

export type RemoteShell = 'posix' | 'windows';

/**
 * Remembers which bootstrap a saved host accepted, so a Windows host does not
 * first receive the POSIX command on every launch. That failed attempt is a full
 * SSH login: a second agent approval, security-key touch or password/OTP prompt.
 * A hint only: a stale value still falls back to the other shell. A separate
 * sidecar keeps the settings format older desktop releases read unchanged.
 */
export class RemoteShellStore {
  private readonly writer: AtomicJsonFile;
  private shells = new Map<string, { readonly shell: RemoteShell; readonly destination: string }>();
  private writing: Promise<void> = Promise.resolve();
  constructor(private readonly path: string) { this.writer = new AtomicJsonFile(path, 64 * 1024); }

  /** A missing or damaged file only costs the detection it would have saved. */
  async load(): Promise<void> {
    try {
      if ((await stat(this.path)).size > 64 * 1024) return;
      const raw: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      if (!raw || typeof raw !== 'object' || !('version' in raw) || raw.version !== 1 || !('hosts' in raw) || !raw.hosts || typeof raw.hosts !== 'object') return;
      for (const [id, value] of Object.entries(raw.hosts).slice(0, 100)) {
        if (!value || typeof value !== 'object' || !('shell' in value) || !('destination' in value)) continue;
        const { shell, destination } = value;
        if ((shell === 'posix' || shell === 'windows') && typeof destination === 'string' && /^[a-f0-9]{64}$/.test(destination)) this.shells.set(id, { shell, destination });
      }
    } catch { this.shells = new Map(); }
  }

  get(host: RemoteHost): RemoteShell | undefined {
    const saved = this.shells.get(host.id);
    return saved?.destination === destination(host) ? saved.shell : undefined;
  }

  /** Writes are serialized and best effort; the in-memory value applies at once. */
  set(host: RemoteHost, shell: RemoteShell): Promise<void> {
    if (this.get(host) === shell) return this.writing;
    this.shells.set(host.id, { shell, destination: destination(host) });
    const hosts = Object.fromEntries(this.shells);
    this.writing = this.writing.then(() => this.writer.write(JSON.stringify({ version: 1, hosts }))).catch(() => undefined);
    return this.writing;
  }
}

/** Editing where a host points invalidates what was learned about it. */
function destination(host: RemoteHost): string {
  return createHash('sha256').update(JSON.stringify([host.host, host.user ?? null, host.port ?? null, host.configFile ?? null])).digest('hex');
}
