import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DesktopUpdate, DesktopUpdateAction } from '@elevenex/shared';
import { downloadPinnedArchive, type Fetch } from '../backend/download';
import { verifyInstaller } from './install';
import { discover, projectUrl, type Candidate, type Installation } from './feed';

interface UpdateOptions {
  readonly root: string;
  readonly current: Installation | null;
  readonly request?: Fetch;
  readonly publish: (state: DesktopUpdate) => void;
  readonly open: (url: string) => Promise<void>;
  readonly install: (path: string, digest: string) => Promise<boolean>;
}

const interval = 6 * 60 * 60_000;

/** One instance per profile, independent of the selected machine and window. */
export class DesktopUpdates {
  private snapshot: DesktopUpdate;
  private candidate?: Candidate;
  private staged?: string;
  private cached?: string;
  private timer?: NodeJS.Timeout;
  private active?: AbortController;
  private stopped = false;
  private saving = Promise.resolve();
  private lastAttempt = 0;

  constructor(private readonly options: UpdateOptions) {
    const { current } = options;
    this.snapshot = { revision: 0, phase: current ? 'idle' : 'disabled', installer: current?.installer ?? null,
      build: current?.build ?? 0, channel: current?.channel ?? '', automatic: false, checkedAt: null, nextBuild: null,
      received: 0, total: null, error: null };
  }

  get state(): DesktopUpdate { return this.snapshot; }

  async start(): Promise<void> {
    const { current, root } = this.options;
    if (!current) return;
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      // Keep at most one completed download. Its name is only a hint, never a
      // source of trust. The next check supplies the expected digest again.
      let newest = current.build;
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const path = join(root, entry.name);
        const match = /^pending-([1-9][0-9]{0,14})$/.exec(entry.name);
        if (match && Number(match[1]) > newest) {
          await this.clearCache();
          this.cached = path;
          newest = Number(match[1]);
        } else if (match || /^stage-[a-zA-Z0-9]{6}$/.test(entry.name)) {
          await rm(path, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      const setting = await readFile(join(root, 'checks'), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return 'on';
        throw error;
      });
      this.patch({ automatic: setting === 'on' });
      this.schedule(30_000);
    } catch { this.patch({ error: 'Could not load automatic check settings.' }); }
  }

  private async clearCache(): Promise<void> {
    if (this.cached) await rm(this.cached, { recursive: true, force: true }).catch(() => undefined);
    this.cached = undefined;
    this.staged = undefined;
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    if (!this.stopped && this.state.automatic) {
      this.timer = setTimeout(() => {
        this.schedule(interval);
        if (Date.now() - this.lastAttempt >= 60_000) void this.check();
      }, delay).unref();
    }
  }

  setAutomatic(enabled: boolean): Promise<void> {
    if (!this.options.current || this.stopped) throw new Error('Updates unavailable');
    const write = this.saving.then(async () => {
      const file = join(this.options.root, 'checks');
      await writeFile(file + '.tmp', enabled ? 'on' : 'off', { mode: 0o600 });
      await rename(file + '.tmp', file);
      this.patch({ automatic: enabled });
      this.schedule(30_000);
    });
    this.saving = write.catch(() => undefined);
    return write;
  }

  async action(action: DesktopUpdateAction): Promise<void> {
    const { current, open } = this.options;
    if (this.stopped || !current) return;
    switch (action) {
      case 'check': return this.check();
      case 'download': return this.download();
      case 'cancel':
        if (this.state.phase === 'downloading') this.active?.abort();
        return;
      case 'install': return this.install();
      case 'changes':
        if (this.candidate) await open(projectUrl + '/compare/' + current.version + '...' + this.candidate.version);
        return;
      case 'release':
        await open(projectUrl + '/releases' + (this.candidate ? '/tag/runtime-' + this.candidate.version : ''));
        return;
      default: throw new Error('Unknown update action');
    }
  }

  private patch(changes: Partial<DesktopUpdate>): void {
    if (this.stopped) return;
    this.snapshot = { ...this.snapshot, ...changes, revision: this.snapshot.revision + 1 };
    this.options.publish(this.snapshot);
  }

  private async check(): Promise<void> {
    const { current, request } = this.options;
    const previous = this.state.phase;
    if (!current || this.active || this.staged || this.stopped) return;
    if (Date.now() - this.lastAttempt < 5000) {
      this.patch({ error: 'Please wait a few seconds before checking again.' });
      return;
    }
    this.lastAttempt = Date.now();
    const operation = this.active = new AbortController();
    this.patch({ phase: 'checking', error: null });
    try {
      const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(25_000)]);
      const result = await discover(current, signal, request);
      signal.throwIfAborted();
      this.candidate = result ?? undefined;
      if (this.cached) {
        const path = join(this.cached, current.archive);
        if (result && this.cached === join(this.options.root, 'pending-' + result.build)) {
          try {
            await verifyInstaller(path, result.digest);
            this.staged = path;
          } catch { await this.clearCache(); }
        } else await this.clearCache();
      }
      this.patch({ phase: this.staged ? 'ready' : this.candidate ? 'available' : 'current',
        nextBuild: this.candidate?.build ?? null, checkedAt: Date.now() });
    } catch {
      this.patch({ phase: previous === 'current' ? 'idle' : previous, error: 'Couldn’t check GitHub for updates. Check your connection or try again later.' });
    } finally { this.active = undefined; }
  }

  private async download(): Promise<void> {
    const { current, root, request } = this.options;
    if (!current || !this.candidate || this.active || this.state.phase !== 'available') return;
    const operation = this.active = new AbortController();
    this.patch({ phase: 'downloading', error: null, received: 0, total: null });
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(root, 'stage-'));
      const path = join(directory, current.archive);
      const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(30 * 60_000)]);
      await downloadPinnedArchive(this.candidate.url, path, this.candidate.digest, signal,
        ({ receivedBytes, totalBytes }) => this.patch({ received: receivedBytes, total: totalBytes }), request);
      signal.throwIfAborted();
      const completed = join(root, 'pending-' + this.candidate.build);
      await rename(directory, completed);
      this.cached = completed;
      this.staged = join(completed, current.archive);
      this.patch({ phase: 'ready' });
    } catch {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      this.patch({ phase: 'available', error: operation.signal.aborted ? null : 'Couldn’t download and verify the update. Try again or get the installer from GitHub.' });
    } finally { this.active = undefined; }
  }

  private async install(): Promise<void> {
    if (this.state.phase !== 'ready' || !this.staged || !this.candidate) return;
    this.patch({ phase: 'installing', error: null });
    try {
      if (!await this.options.install(this.staged, this.candidate.digest)) this.patch({ phase: 'ready' });
    } catch {
      await this.clearCache();
      this.patch({ phase: 'available', error: 'Installation couldn’t start. Download again or use the installer on GitHub.' });
    }
  }

  shutdownCancelled(): void {
    if (this.state.phase === 'installing') this.patch({ phase: 'ready' });
  }

  dispose(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.active?.abort();
    return this.saving;
  }
}
