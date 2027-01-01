import { DestroyRef, computed, effect, inject, signal, untracked, type Signal } from '@angular/core';
import type { WorkspaceChange, WorkspaceThread } from '@elevenex/shared';
import { PhoneDevice } from '../host/phone-device';
import type { ThreadPin } from '../host/phone-pins';
import { PhoneWorkspace } from '../phone-workspace';
import { patchThreads, ThreadChanges } from './thread-window';

function matches(pin: ThreadPin, row: WorkspaceThread): boolean {
  return row.session.id === pin.sessionId && row.session.taskId === pin.taskId &&
    row.task.id === pin.taskId && row.task.projectId === pin.projectId;
}

const upgrade = 'Update Elevenex on this machine to check pins outside this page.';

/** The directory owns one bounded lookup, independent of pagination and the selected chat. */
export class PinnedThreads {
  private readonly hub = inject(PhoneWorkspace);
  readonly saved = inject(PhoneDevice).pins;
  readonly expanded = signal(false);
  readonly loading = signal(false);
  private readonly failure = signal('');
  private readonly unsupported = signal(false);
  readonly error = computed(() => this.unsupported() ? upgrade : this.failure());
  readonly canRetry = computed(() => !!this.failure() && !this.unsupported());
  private readonly refresh = signal(0);
  private readonly rows = signal<readonly WorkspaceThread[]>([]);
  private readonly targets = computed(() => ({
    tasks: new Set(this.saved.items().map(pin => pin.taskId)),
    sessions: new Set(this.saved.items().map(pin => pin.sessionId)),
  }));
  private readonly checked = new Map<number, ThreadPin>();
  private readonly scope = signal<string | null>(null);
  private changes?: ThreadChanges;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly restored = new Set<number>();

  constructor(visible: Signal<boolean>, limited: Signal<boolean>,
    private readonly activePage: (scope: string) => readonly WorkspaceThread[]) {
    const membership = computed(() => this.saved.items().map(pin =>
      [pin.projectId, pin.taskId, pin.sessionId].join('/')).sort().join(','));
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
    effect(onCleanup => {
      const scope = this.hub.scope(), show = visible() && this.hub.nav.route().screen === 'threads';
      const legacy = limited();
      membership();
      this.refresh();
      untracked(() => {
        const pins = this.saved.items();
        if (scope !== this.scope()) {
          this.scope.set(scope);
          this.unsupported.set(false);
          this.restored.clear();
          this.clear();
        }
        for (const id of this.restored) if (!this.targets().sessions.has(id)) this.restored.delete(id);
        for (const [id, old] of this.checked) {
          if (!pins.some(pin => pin.sessionId === id && pin.taskId === old.taskId && pin.projectId === old.projectId)) {
            this.checked.delete(id);
            this.restored.delete(id);
          }
        }
        this.rows.update(rows => rows.filter(row => this.checked.has(row.session.id)));
        if (!pins.length) { this.expanded.set(false); this.failure.set(''); return; }
        if (!scope || !show) return;
        if (legacy) this.unsupported.set(true);
        if (this.unsupported()) return;
        const missing = pins.filter(pin => !this.checked.has(pin.sessionId));
        this.failure.set('');
        if (!missing.length) return;
        const request = new AbortController();
        this.loading.set(true);
        this.changes = new ThreadChanges();
        onCleanup(() => {
          request.abort();
          this.changes = undefined;
          this.loading.set(false);
        });
        void this.read(scope, missing, request.signal);
      });
    });
  }

  row(pin: ThreadPin): WorkspaceThread | undefined {
    const scope = this.scope();
    if (!scope || scope !== this.hub.scope()) return undefined;
    const rows = this.unsupported() ? this.activePage(scope) : this.rows();
    return rows.find(row => matches(pin, row));
  }

  open(pin: ThreadPin): void {
    if (this.hub.scope() && this.saved.items().includes(pin) && this.row(pin)) this.hub.nav.thread(pin);
  }

  update(change: WorkspaceChange): void {
    if (!change.reset && !change.projects && !change.sessions.length && !change.tasks.length && !change.gone.length) return;
    if (!this.saved.items().length || !this.scope() || this.scope() !== this.hub.scope() || this.unsupported()) return;
    const delta = new ThreadChanges();
    delta.add(change, this.targets());
    if (delta.sessions.size || delta.tasks.size) {
      this.changes?.add(change, this.targets());
      this.rows.update(rows => patchThreads(rows, delta, 'all'));
    }
    // A restored worker may be off-page. Probe only on its transition back to active,
    // even if its old project is inaccessible and more status events keep arriving.
    let restored = false;
    for (const pin of this.saved.items()) {
      const session = delta.sessions.get(pin.sessionId);
      if (session === undefined) continue;
      if (!session || session.status === 'archived' || session.archivedAt) this.restored.delete(pin.sessionId);
      else if (session.taskId === pin.taskId && this.checked.has(pin.sessionId) && !this.row(pin) && !this.restored.has(pin.sessionId)) {
        this.restored.add(pin.sessionId);
        restored = true;
      }
    }
    if ((change.reset || change.projects || restored) && !this.timer) {
      this.timer = setTimeout(() => this.retry(), 350);
    }
  }

  retry(): void {
    this.clear();
    this.refresh.update(n => n + 1);
  }

  private clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.checked.clear();
    this.rows.set([]);
    this.failure.set('');
  }

  private async read(scope: string, pins: readonly ThreadPin[], signal: AbortSignal): Promise<void> {
    const result = await this.hub.connection.engine.threads(scope, { view: 'all', ids: pins.map(pin => pin.sessionId) }, signal);
    if (signal.aborted || this.hub.scope() !== scope || !this.changes) return;
    const changes = this.changes;
    this.changes = undefined;
    this.loading.set(false);
    if (!result.ok) {
      const status = result.error.status;
      if (status === 400 || status === 404 || status === 405) this.unsupported.set(true);
      else this.failure.set(status === 403 ? 'Access to pinned conversations was denied.' :
        'Couldn’t verify pinned conversations. Try again.');
      return;
    }
    for (const pin of pins) this.checked.set(pin.sessionId, pin);
    // A reused session number cannot transfer a pin to another project or task.
    const valid = result.value.items.filter(row => pins.some(pin => matches(pin, row)));
    this.rows.update(rows => [...rows, ...patchThreads(valid, changes, 'all')]);
  }
}
