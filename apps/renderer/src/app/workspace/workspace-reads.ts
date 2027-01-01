import { signal } from '@angular/core';
import type { BackendClientError } from '@elevenex/shared';

export interface SidebarRead {
  readonly scope: string;
  readonly current: () => boolean;
  readonly quietly: boolean;
  readonly failed: (error: BackendClientError) => void;
}

type Read = (request: SidebarRead) => Promise<boolean>;

function interrupted(error: BackendClientError): boolean {
  return error.code === 'transport' || error.code === 'timeout' || error.code === 'unavailable' ||
    (error.code === 'http' && [502, 503, 504].includes(error.status ?? 0) &&
      error.reason !== 'git-timeout' && error.reason !== 'still-running');
}

/** Navigation takes priority over background reads. Only the current request
 * owns the loading indicator, errors and retries, even within the same scope. */
export class WorkspaceReads {
  private readonly pending = signal(false);
  readonly loading = this.pending.asReadonly();
  private active?: SidebarRead;
  private refreshing?: { readonly project: string; readonly done: Promise<void> };
  private unread = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private retryOpening = false;
  private openingRetries = 0;

  constructor(private readonly owner: {
    scope(): string | null;
    project(): string;
    hidden(): boolean;
    opening(): boolean;
    started(): void;
    failed(message: string): void;
    refresh: Read;
  }) {}

  reset(): void {
    this.active = undefined; this.refreshing = undefined; this.pending.set(false);
    this.unread = 0; this.retryOpening = false; this.openingRetries = 0;
    clearTimeout(this.timer); this.timer = undefined;
  }

  refresh(): Promise<void> {
    if (!this.owner.scope()) return Promise.resolve();
    // Creating or archiving a project can change the target of an ongoing refresh.
    const project = this.owner.project();
    if (this.refreshing?.project === project) return this.refreshing.done;
    const done = this.run('refresh', this.owner.refresh).then(() => undefined);
    this.refreshing = { project, done };
    return done;
  }

  navigate(read: Read): Promise<boolean> { return this.run('navigate', read); }

  /** Events that overtook a snapshot need one more read after it finishes. */
  invalidate(): void { this.unread++; this.resume(); }

  resume(): void {
    if (this.active || this.timer !== undefined || !this.owner.scope() || this.owner.hidden()) return;
    if (this.retryOpening) { this.openingRetries++; void this.refresh(); }
    else if (this.unread && !this.owner.opening()) void this.run('background', this.owner.refresh);
  }

  private async run(kind: 'refresh' | 'navigate' | 'background', read: Read): Promise<boolean> {
    const scope = this.owner.scope();
    if (!scope) return false;
    const quietly = kind === 'background', opening = this.owner.opening(), unread = this.unread;
    let retryable = false, done = false;
    const request: SidebarRead = {
      scope, quietly,
      current: () => this.active === request && this.owner.scope() === scope,
      failed: error => {
        const temporary = interrupted(error);
        if (!quietly || !temporary) this.owner.failed(error.message);
        retryable ||= temporary;
      },
    };
    this.active = request; this.refreshing = undefined; this.retryOpening = false;
    clearTimeout(this.timer); this.timer = undefined;
    this.pending.set(!quietly);
    if (!quietly) this.owner.started();
    try {
      done = await read(request);
      return done && request.current();
    } finally {
      if (this.active === request) {
        this.active = undefined; this.refreshing = undefined; this.pending.set(false);
        // A refusal needs a manual refresh or a new invalidation, never a polling loop.
        if (kind !== 'navigate' && this.unread === unread && (done || !retryable)) this.unread = 0;
        // A failed opening has no stream yet. Give transient connection failures
        // two more chances, leaving Refresh available between attempts.
        this.retryOpening = !done && retryable && opening && this.openingRetries < 2;
        if (this.retryOpening || quietly && !done && retryable) {
          this.timer = setTimeout(() => { this.timer = undefined; this.resume(); }, 5000);
        } else this.resume();
      }
    }
  }
}
