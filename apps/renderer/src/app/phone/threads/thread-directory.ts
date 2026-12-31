import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal } from '@angular/core';
import type { WorkspaceSession, WorkspaceTask, WorkspaceTaskMatch } from '@elevenex/shared';
import type { ProjectMark } from '../../tasks';
import { PhoneDevice } from '../host/phone-device';
import { PhoneWorkspace } from '../phone-workspace';

export interface ThreadRow {
  readonly task: WorkspaceTask;
  readonly session: WorkspaceSession;
  readonly project: ProjectMark;
  readonly draft?: string;
}

export const filters = ['All', 'Running', 'Drafts'] as const;
export type ThreadFilter = typeof filters[number];

export function threadTime(timestamp: string, now: number): string {
  const age = Math.max(0, now - Date.parse(timestamp));
  if (!Number.isFinite(age)) return '';
  if (age < 60_000) return 'now';
  if (age < 3_600_000) return Math.floor(age / 60_000) + 'm';
  if (age < 86_400_000) return Math.floor(age / 3_600_000) + 'h';
  if (age < 7 * 86_400_000) return Math.floor(age / 86_400_000) + 'd';
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** New arrivals append to the current reading order. An update never moves the row under a finger. */
export function orderThreads(rows: readonly ThreadRow[], before: readonly ThreadRow[]): ThreadRow[] {
  const rank = new Map(before.map((row, i) => [row.session.id, i]));
  return [...rows].sort((a, b) => (rank.get(a.session.id) ?? Infinity) - (rank.get(b.session.id) ?? Infinity) ||
    b.session.updatedAt.localeCompare(a.session.updatedAt) || b.session.id - a.session.id);
}

@Injectable()
export class ThreadDirectory {
  private readonly hub = inject(PhoneWorkspace);
  private readonly device = inject(PhoneDevice);
  private readonly store = this.hub.store;
  readonly query = signal('');
  readonly filter = signal<ThreadFilter>('All');
  readonly archive = signal(false);
  readonly count = signal(40);
  readonly now = signal(Date.now());
  readonly rows = linkedSignal<readonly ThreadRow[], readonly ThreadRow[]>({
    source: () => {
      const known = this.store.conversations();
      const drafts = new Map(this.device.drafts().map(({ target, draft }) => [
        target.taskId + '/' + target.sessionId, draft.text || (draft.pending || draft.retained?.length ? 'Check delivery' : ''),
      ]));
      return this.store.taskRows().flatMap(task => {
        const group = known.get(task.id);
        const project = this.hub.mark(task.projectId, task.projectName);
        return (group?.rows ?? []).map(session => ({ task, session, project, draft: drafts.get(task.id + '/' + session.id) }));
      });
    },
    computation: (rows, previous) => orderThreads(rows, previous?.value ?? []),
  });
  readonly matches = computed(() => {
    const query = this.query().toLocaleLowerCase().trim().split(/\s+/), filter = this.filter();
    return this.rows().filter(({ session, task, draft }) => {
      if (filter === 'Running' && session.status !== 'running' || filter === 'Drafts' && !draft) return false;
      const haystack = [session.name, task.name, task.projectName, task.branchName, session.provider, draft].join(' ').toLocaleLowerCase();
      return query.every(word => haystack.includes(word));
    });
  });
  readonly elsewhere = computed(() => {
    if (this.filter() !== 'Drafts') return [];
    const shown = new Set(this.rows().map(row => row.session.id));
    return this.device.drafts().filter(({ target, draft }) => target.sessionId && !shown.has(target.sessionId) &&
      draft.text.toLocaleLowerCase().includes(this.query().trim().toLocaleLowerCase()));
  });

  constructor() {
    const timer = setInterval(() => { if (!document.hidden) this.now.set(Date.now()); }, 30_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }
}

/** Metadata search is bounded by the engine. A late reply cannot overwrite a new query. */
@Injectable()
export class TaskSearch {
  private readonly hub = inject(PhoneWorkspace);
  readonly query = signal('');
  readonly state = signal<'active' | 'finished'>('active');
  readonly rows = signal<readonly WorkspaceTaskMatch[]>([]);
  readonly loading = signal(false);
  readonly error = signal('');

  constructor() {
    effect(onCleanup => {
      const query = this.query().trim(), scope = this.hub.scope(), state = this.state();
      this.rows.set([]);
      this.error.set('');
      this.loading.set(false);
      if (query.length < 2 || !scope) return;
      this.loading.set(true);
      let current = true;
      const timer = setTimeout(async () => {
        const result = await this.hub.api.workspaceSearchTasks(scope, { projectId: null, query, state });
        if (!current || this.hub.scope() !== scope || query !== this.query().trim() || state !== this.state()) return;
        this.loading.set(false);
        if (result.ok) this.rows.set(result.value);
        else this.error.set(result.error.message);
      }, 220);
      onCleanup(() => { current = false; clearTimeout(timer); });
    });
  }
}
