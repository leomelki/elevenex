import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceThread, WorkspaceThreadQuery, WorkspaceTaskMatch } from '@elevenex/shared';
import type { ProjectMark } from '../../tasks';
import { PhoneDevice } from '../host/phone-device';
import { includesThread } from '../host/thread-http';
import { PhoneWorkspace } from '../phone-workspace';
import { ThreadWindow } from './thread-window';
import { PinnedThreads } from './pinned-threads';

export interface ThreadRow extends WorkspaceThread {
  readonly project: ProjectMark;
  readonly draft?: string;
}

export const filters = ['All', 'Unread', 'Running', 'Drafts'] as const;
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

const views = { All: 'all', Unread: 'unread', Running: 'running' } as const;

@Injectable()
export class ThreadDirectory {
  private readonly hub = inject(PhoneWorkspace);
  private readonly device = inject(PhoneDevice);
  private readonly store = this.hub.store;
  private readonly destroy = inject(DestroyRef);
  private readonly unsupported = signal<string | null>(null);
  readonly limited = computed(() => !!this.unsupported() && this.unsupported() === this.hub.scope());
  private readonly makeWindow = () => new ThreadWindow(this.hub.connection.engine, scope => {
    if (this.hub.scope() === scope) this.unsupported.set(scope);
  });
  readonly list = this.makeWindow();
  readonly waiting = this.makeWindow();
  readonly running = this.makeWindow();
  readonly query = signal('');
  readonly filter = signal<ThreadFilter>('All');
  readonly archive = signal(false);
  readonly showPins = computed(() => !this.archive() && this.filter() === 'All' && !this.query().trim());
  readonly pins = new PinnedThreads(this.showPins, this.limited, scope =>
    this.limited() ? this.local().filter(({ session }) => includesThread('all', session.status)) : this.list.activePage(scope));
  readonly pinned = computed(() => this.showPins() ? this.pins.saved.items().map(pin => {
    const row = this.pins.row(pin);
    return { pin, row: row && this.decorate(row), draft: this.drafts().get(pin.taskId + '/' + pin.sessionId) };
  }) : []);
  readonly count = signal(40);
  readonly now = signal(Date.now());
  readonly draftError = this.device.storageError;
  private readonly view = computed<WorkspaceThreadQuery['view'] | null>(() => {
    const filter = this.filter();
    return this.archive() ? 'archived' : filter === 'Drafts' ? null : views[filter];
  });
  private readonly drafts = computed(() => new Map(this.device.drafts().map(({ target, draft }) => [
    target.taskId + '/' + target.sessionId, draft.text || (draft.pending || draft.retained?.length ? 'Check delivery' : ''),
  ])));
  private readonly local = computed(() => {
    const known = this.store.conversations();
    return this.store.taskRows().flatMap(task => (known.get(task.id)?.rows ?? []).map(session => ({ task, session })));
  });
  // Keep metadata for at most the device's saved targets, even when opening a chat moves the sidebar.
  private readonly saved = linkedSignal<{ drafts: ReadonlyMap<string, string>; known: readonly WorkspaceThread[] }, readonly WorkspaceThread[]>({
    source: () => ({ drafts: this.drafts(), known: [...this.local(), ...this.list.items()] }),
    computation: ({ drafts, known }, previous): readonly WorkspaceThread[] => {
      const byId = new Map<number, WorkspaceThread>();
      for (const row of [...previous?.value ?? [], ...known]) {
        if (drafts.has(row.task.id + '/' + row.session.id)) byId.set(row.session.id, row);
      }
      return [...byId.values()];
    },
  });
  readonly elsewhere = computed(() => {
    if (this.view()) return [];
    const shown = new Set(this.saved().map(row => row.task.id + '/' + row.session.id));
    return this.device.drafts().filter(({ target, draft }) => target.sessionId && !shown.has(target.taskId + '/' + target.sessionId) &&
      draft.text.toLocaleLowerCase().includes(this.query().trim().toLocaleLowerCase()));
  });

  private decorate({ task, session }: WorkspaceThread): ThreadRow {
    return { task, session, project: this.hub.mark(task.projectId, task.projectName),
      draft: this.drafts().get(task.id + '/' + session.id) };
  }

  readonly matches = computed(() => {
    const view = this.view();
    if (view && !this.limited()) return this.list.items().map(row => this.decorate(row));
    const query = this.query().toLocaleLowerCase().trim().split(/\s+/);
    const rows = view ? this.local().filter(row => includesThread(view, row.session.status)) : this.saved();
    return rows.map(row => this.decorate(row)).filter(({ session, task, draft }) => {
      const haystack = [session.name, task.name, task.projectName, task.branchName, session.provider, draft].join(' ').toLocaleLowerCase();
      return query.every(word => haystack.includes(word));
    });
  });
  readonly rows = linkedSignal<readonly ThreadRow[], readonly ThreadRow[]>({
    source: () => {
      const known = new Map<number, ThreadRow>();
      for (const row of [...this.local(), ...this.waiting.items(), ...this.running.items()]) {
        known.set(row.session.id, this.decorate(row));
      }
      return [...known.values()];
    },
    computation: (rows, previous) => orderThreads(rows, previous?.value ?? []),
  });

  constructor() {
    const timer = setInterval(() => { if (!document.hidden) this.now.set(Date.now()); }, 30_000);
    let deskTimer: ReturnType<typeof setTimeout> | undefined;
    this.destroy.onDestroy(() => { clearInterval(timer); clearTimeout(deskTimer); });
    this.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      this.pins.update(change);
      if (!this.hub.scope() || this.limited() ||
          !(change.projects || change.reset || change.tasks.length || change.sessions.length || change.gone.length)) return;
      this.list.update(change);
      this.waiting.update(change);
      this.running.update(change);
      // Desk can't name a newly waiting agent from an unknown task using a session event alone.
      // Batch these misses. Ordinary status updates and typing never initiate a rescan.
      if (this.hub.nav.route().screen !== 'desk' || deskTimer) return;
      const known = new Set(this.rows().map(row => row.session.id));
      const missing = change.sessions.some(session =>
        (includesThread('attention', session.status) || includesThread('running', session.status)) &&
        !known.has(session.id));
      if (missing || change.reset || change.projects) {
        deskTimer = setTimeout(() => {
          deskTimer = undefined;
          const scope = this.hub.scope();
          if (scope && this.hub.nav.route().screen === 'desk' && !this.limited()) void this.readDesk(scope, false, false);
        }, 350);
      }
    });
    effect(onCleanup => {
      const scope = this.hub.scope(), screen = this.hub.nav.route().screen;
      if (!scope || this.limited()) return;
      if (screen === 'desk') {
        const needsWaiting = this.waiting.select(scope, 'attention', '');
        const needsRunning = this.running.select(scope, 'running', '');
        void untracked(() => this.readDesk(scope, needsWaiting, needsRunning));
        onCleanup(() => {
          clearTimeout(deskTimer);
          deskTimer = undefined;
          this.waiting.cancel();
          this.running.cancel();
        });
      } else if (screen === 'threads') {
        const view = this.view(), query = this.query().trim();
        if (!view) return;
        let delay: ReturnType<typeof setTimeout> | undefined;
        onCleanup(() => { clearTimeout(delay); this.list.cancel(); });
        if (!this.list.select(scope, view, query)) return;
        this.list.loading.set(true);
        const start = () => void this.list.load(scope, query);
        if (query) delay = setTimeout(start, 180);
        else untracked(start);
      }
    });
  }

  private async readDesk(scope: string, waiting: boolean, running: boolean): Promise<void> {
    // Probe sequentially so a legacy host receives just one unsupported request.
    if (waiting || this.waiting.changed()) await this.waiting.load(scope, '', 'latest', 12);
    if (this.destroy.destroyed || this.hub.scope() !== scope || this.limited() || this.hub.nav.route().screen !== 'desk') return;
    if (running || this.running.changed()) await this.running.load(scope, '', 'latest', 12);
  }

  browse(filter: 'Running' | 'Unread'): void {
    // A deliberate Desk shortcut should include newly arrived matches, even for the same filter.
    this.list.startOver();
    this.archive.set(false);
    this.filter.set(filter);
    this.query.set('');
    this.count.set(40);
    this.hub.nav.remember('/threads', { top: 0, focus: filter });
    this.hub.nav.open({ screen: 'threads' });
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
