import type { BackendResult, WorkspaceRevision } from '@elevenex/shared';

interface RevisionWaiter {
  wait(after: number, requestId: string): Promise<BackendResult<WorkspaceRevision>>;
  cancel(requestId: string): Promise<void>;
}

/** Owns the visible window's invalidation cursor and cancellable wait. Older
 * engines keep revision polling; newer engines wake directly on semantic changes.
 */
export class WorkspaceNavigationObserver {
  private timer?: ReturnType<typeof setTimeout>;
  private revision?: number;
  private reading = false;
  private initial = true;
  private awaitingAvailability = false;
  private stopped = false;
  private supportsWait = false;
  private resumeRequested = false;
  private requestId?: string;
  readonly visibilityChanged = () => {
    if (this.hidden()) { clearTimeout(this.timer); this.cancelWait(); }
    else if (this.reading) this.resumeRequested = true;
    else void this.check();
  };

  constructor(
    private readonly document: Document,
    private readonly read: () => Promise<BackendResult<WorkspaceRevision>>,
    private readonly canRefresh: () => boolean,
    private readonly changed: () => Promise<void | false>,
    private readonly failed: (message: string) => void,
    private readonly waiter?: RevisionWaiter,
    private readonly nativeHidden: () => boolean = () => false,
  ) {
    this.document.addEventListener('visibilitychange', this.visibilityChanged);
    this.document.defaultView?.addEventListener('focus', this.visibilityChanged);
    void this.check();
  }

  /** The workspace finished loading or mutating. Resume a deferred read once. */
  availabilityChanged(): void {
    if (this.awaitingAvailability && !this.hidden() && this.canRefresh()) void this.check();
  }

  /** The focused conversation changed. Reuse the current watch slot immediately
   * so a later launch is observed against the new conversation's baseline. */
  restartWait(): void {
    if (this.stopped || this.hidden()) return;
    if (this.reading) { this.resumeRequested = true; this.cancelWait(); }
    else void this.check();
  }

  dispose(): void {
    this.stopped = true; clearTimeout(this.timer); this.cancelWait();
    this.document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.document.defaultView?.removeEventListener('focus', this.visibilityChanged);
  }

  private cancelWait(): void {
    const requestId = this.requestId;
    this.requestId = undefined;
    if (requestId) void this.waiter?.cancel(requestId).catch(() => undefined);
  }

  private async check(): Promise<void> {
    if (this.stopped || this.reading) return;
    clearTimeout(this.timer);
    if (this.hidden()) return;
    const initial = this.initial;
    if (!initial && !this.canRefresh()) { this.awaitingAvailability = true; return; }
    this.awaitingAvailability = false;
    this.reading = true;
    let delay = this.supportsWait ? 1000 : 5000;
    try {
      const requestId = this.supportsWait && this.revision !== undefined ? crypto.randomUUID() : undefined;
      this.requestId = requestId;
      const result = requestId && this.waiter && this.revision !== undefined
        ? await this.waiter.wait(this.revision, requestId) : await this.read();
      this.requestId = undefined;
      if (this.stopped || this.hidden() || (!initial && !this.canRefresh())) return;
      this.initial = false;
      if (result.ok && result.value.version === 1) {
        this.supportsWait = result.value.revisionWait === true && !!this.waiter;
        const changed = this.revision === undefined || result.value.revision !== this.revision;
        // A superseded project page still needs this revision in the new view.
        if (changed && await this.changed() === false) return;
        // Advance only after successful reconciliation. Changes during reads
        // remain newer than this cursor and immediately wake the next wait.
        this.revision = result.value.revision;
        if (this.supportsWait) delay = 0;
      } else if (initial) this.failed(!result.ok && result.error.code === 'http' && result.error.status === 404 ? 'This backend needs an update before it can open the workspace.' : 'The workspace could not connect. Refresh to try again.');
    } catch {
      if (initial && !this.stopped && !this.hidden()) {
        this.initial = false;
        this.failed('The workspace could not connect. Refresh to try again.');
      }
    }
    finally {
      this.requestId = undefined; this.reading = false;
      if (this.resumeRequested) { delay = 0; this.resumeRequested = false; }
      this.schedule(delay);
    }
  }

  private hidden(): boolean { return this.document.hidden || this.nativeHidden(); }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    if (this.stopped || this.hidden()) return;
    if (!this.initial && !this.canRefresh()) { this.awaitingAvailability = true; return; }
    this.timer = setTimeout(() => { this.timer = undefined; void this.check(); }, delay);
  }
}
