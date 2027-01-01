import { computed, signal } from '@angular/core';
import type { WorkspaceChange, WorkspaceSession, WorkspaceTask, WorkspaceThread, WorkspaceThreadQuery } from '@elevenex/shared';
import type { PhoneEngine } from '../host/phone-engine';

type View = WorkspaceThreadQuery['view'];
const windowLimit = 200;

/** Only the newest metadata per identity can overtake a read. */
export class ThreadChanges {
  readonly sessions = new Map<number, WorkspaceSession | null>();
  readonly tasks = new Map<number, WorkspaceTask>();

  add(change: WorkspaceChange, only?: { tasks: ReadonlySet<number>; sessions: ReadonlySet<number> }): void {
    for (const task of change.tasks) if (!only || only.tasks.has(task.id)) this.tasks.set(task.id, task);
    for (const session of change.sessions) if (!only || only.sessions.has(session.id)) this.sessions.set(session.id, session);
    for (const id of change.gone) if (!only || only.sessions.has(id)) this.sessions.set(id, null);
  }
}

/** Update known identities only. New matches wait for a deliberate refresh at the top. */
export function patchThreads(rows: readonly WorkspaceThread[], { sessions, tasks }: ThreadChanges, view: View): readonly WorkspaceThread[] {
  let touched = false;
  const result: WorkspaceThread[] = [];
  for (const row of rows) {
    const next = sessions.get(row.session.id), task = tasks.get(row.task.id);
    if (next === undefined && !task) { result.push(row); continue; }
    touched = true;
    if (next === null || next && next.taskId !== row.task.id || task && task.projectId !== row.task.projectId) continue;
    const session = next ?? row.session;
    if ((view === 'archived') !== (session.status === 'archived' || session.archivedAt !== undefined || task?.state === 'finished')) continue;
    result.push({ task: task ?? row.task, session });
  }
  return touched ? result : rows;
}

/** One bounded reading position. A late task/sidebar page never replaces this list. */
export class ThreadWindow {
  readonly items = signal<readonly WorkspaceThread[]>([]);
  readonly next = signal<string | null>(null);
  readonly full = computed(() => this.items().length >= windowLimit);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly changed = signal(false);
  private pending?: AbortController;
  private changes?: ThreadChanges;
  private key = '';
  private view: View = 'all';
  private ready = false;
  private retryMore = false;

  constructor(private readonly engine: PhoneEngine, private readonly unsupported: (scope: string) => void) {}

  startOver(): void {
    this.cancel();
    this.key = '';
  }

  activePage(scope: string): readonly WorkspaceThread[] {
    const rows = this.items();
    return this.key === JSON.stringify([scope, 'all', '']) ? rows : [];
  }

  select(scope: string, view: View, query: string): boolean {
    const key = JSON.stringify([scope, view, query]);
    if (key !== this.key) {
      this.cancel();
      this.view = view;
      this.key = key;
      this.items.set([]);
      this.next.set(null);
      this.error.set('');
      this.changed.set(false);
      this.ready = false;
      this.retryMore = false;
    }
    return !this.ready;
  }

  update(change: WorkspaceChange): void {
    if (!this.key) return;
    this.changed.set(true);
    const changes = new ThreadChanges();
    changes.add(change);
    this.items.update(rows => patchThreads(rows, changes, this.view));
    if (!this.pending) return;
    this.changes ??= new ThreadChanges();
    this.changes.add(change);
    if (this.changes.sessions.size + this.changes.tasks.size > 1000) {
      this.cancel();
      this.error.set('Conversations changed while loading. Try again.');
    }
  }

  cancel(): void {
    this.pending?.abort();
    this.pending = undefined;
    this.changes = undefined;
    this.loading.set(false);
  }

  async load(scope: string, query: string, mode: 'latest' | 'more' | 'retry' = 'latest', limit = 40): Promise<boolean> {
    const more = mode === 'retry' ? this.retryMore : mode === 'more';
    let cursor = more ? this.next() ?? undefined : undefined;
    if (this.pending || more && !cursor) return false;
    this.retryMore = more;
    this.error.set('');
    this.loading.set(true);
    const request = this.pending = new AbortController();
    const seen = new Set<string>();
    const replace = !more || this.full();
    const rows = new Map((replace ? [] : this.items()).map(row => [row.session.id, row]));
    try {
      // Sparse searches can cross empty scan windows. Bound each gesture even on a broken host.
      for (let scan = 0; scan < 8; scan++) {
        const reply = await this.engine.threads(scope, {
          view: this.view, query: query || undefined, cursor, limit: Math.min(limit, windowLimit - rows.size),
        }, request.signal);
        if (request.signal.aborted) return false;
        if (!reply.ok) {
          if (reply.error.status === 404) this.unsupported(scope);
          else this.error.set(reply.error.message);
          return false;
        }
        const { items, nextCursor } = reply.value;
        if (nextCursor && seen.has(nextCursor)) {
          this.error.set('The conversation list stopped advancing. Refresh to try again.');
          return false;
        }
        const before = rows.size;
        for (const row of items) if (!rows.has(row.session.id)) rows.set(row.session.id, row);
        if (nextCursor && before === rows.size && scan < 7) {
          seen.add(nextCursor);
          cursor = nextCursor;
          continue;
        }
        let result: readonly WorkspaceThread[] = [...rows.values()];
        if (this.changes) result = patchThreads(result, this.changes, this.view);
        this.items.set(result);
        this.next.set(nextCursor);
        this.ready = true;
        if (!more && !this.changes) this.changed.set(false);
        return true;
      }
      return false;
    } finally {
      if (this.pending === request) {
        this.pending = undefined;
        this.changes = undefined;
        this.loading.set(false);
      }
    }
  }
}
