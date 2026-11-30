import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname, relative, sep } from 'node:path';

const activePollMs = 500;
const idlePollMs = 30_000;
const changeDelayMs = 50;

export type RegistrationScan = 'missing' | 'empty' | 'active' | 'retry';

/** Watches only one directory, including before ~/.plannotator/sessions exists.
 * The slow reconciliation covers lost events and replaced directory handles. */
export class RegistrationMonitor {
  private watcher?: FSWatcher;
  private watchingDirectory = false;
  private timer?: NodeJS.Timeout;
  private dueAt = 0;
  private nextScanAt = 0;
  private scanning = false;
  private changed = false;
  private rebind = true;
  private stopped = false;

  constructor(
    private readonly directory: string,
    private readonly scan: () => Promise<RegistrationScan>,
  ) {}

  start(): void {
    // Installing native watches can touch a mounted home directory. Let the
    // backend finish its synchronous initialization before attempting it.
    if (!this.timer && !this.scanning) this.schedule(0);
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.watcher?.close();
    this.watcher = undefined;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    const now = Date.now();
    const due = Math.max(now + delay, this.nextScanAt);
    if (this.timer && this.dueAt <= due) return;
    clearTimeout(this.timer);
    this.dueAt = due;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (delay === idlePollMs) this.rebind = true;
      void this.check();
    }, due - now).unref();
  }

  private notify(): void {
    if (this.scanning) this.changed = true;
    else this.schedule(changeDelayMs);
  }

  private observe(): void {
    this.watcher?.close();
    this.watcher = undefined;
    const parent = dirname(this.directory);
    // Arm the parent before looking for its child, so a first installation
    // cannot create the registry in between a failed watch and registration.
    for (const target of [dirname(parent), parent, this.directory]) {
      const next = relative(target, this.directory).split(sep)[0];
      try {
        const handle = watch(target, { persistent: false }, (_event, file) => {
          if (this.watcher !== handle) return;
          if (!file || file === basename(target) || (next && file === next)) {
            this.rebind = true;
          } else if (next || !file.endsWith('.json')) return;
          this.notify();
        });
        const lost = () => {
          if (this.watcher !== handle) return;
          this.watcher = undefined;
          handle.close();
          if (!this.scanning) this.schedule(activePollMs);
        };
        handle.on('error', lost);
        handle.on('close', lost);
        this.watcher?.close();
        this.watcher = handle;
        this.watchingDirectory = target === this.directory;
      } catch (error) {
        // A missing child can appear while the backend is already running.
        // For inaccessible or unsupported watches, retain the fast poll.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        this.watcher?.close();
        this.watcher = undefined;
      }
    }
  }

  private async check(): Promise<void> {
    this.scanning = true;
    this.changed = false;
    // A producer rewriting many files should cost at most the old active cadence.
    this.nextScanAt = Date.now() + activePollMs;
    if (this.rebind || !this.watcher) {
      this.rebind = false;
      this.observe();
    }
    const result = await this.scan();
    this.scanning = false;
    if (this.stopped) return;
    // Some platforms leave a watch on the old inode after the registry moves.
    if (result === 'missing' && this.watcher && this.watchingDirectory) {
      this.rebind = true;
      this.changed = true;
    }
    const needsChecks =
      result === 'active' || result === 'retry' || !this.watcher;
    const interval = needsChecks ? activePollMs : idlePollMs;
    this.schedule(this.changed ? changeDelayMs : interval);
  }
}
