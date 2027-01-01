import { signal } from '@angular/core';
import type {
  BackendResult, WorkspaceApi, WorkspaceChange, WorkspacePage, WorkspaceSession, WorkspaceSessionQuery, WorkspaceTask, WorkspaceTaskPage, WorkspaceTaskQuery, WorkspaceTaskSessions,
} from '@elevenex/shared';
import { sameBackendData } from '../backend/same-backend-data';

/** Pages of one list that were asked for. */
interface Pages {
  /** Where the list goes on; null at its end. */
  readonly next: string | null;
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}
const unread: Pages = { next: null, loaded: false, loading: false, error: null };

/** What the window knows of a task's conversations. */
export interface TaskConversations {
  /** Open ones: the top level by age, then the nested ones in their order. */
  readonly rows: readonly WorkspaceSession[];
  /** Older ones at the top level. */
  readonly older: Pages;
  /** Nested ones, by parent. */
  readonly children: ReadonlyMap<number, Pages>;
  readonly archive: Pages & {
    readonly rows: readonly WorkspaceSession[];
    /** There are archived ones, read or not. */
    readonly exists: boolean;
  };
}

export type OutlineQuery = Pick<WorkspaceTaskQuery, 'projectId' | 'state' | 'task' | 'session' | 'cursor'>;
type Outcome<T> = Promise<BackendResult<T>>;

/** Puts what is known of one of the lists where it belongs. */
type ListChange = (pages: Pages, known: TaskConversations) => Partial<TaskConversations>;
const nested = (parent: number): ListChange => (pages, known) => ({ children: new Map(known.children).set(parent, pages) });
const archived: ListChange = (pages, known) => ({ archive: { ...known.archive, ...pages } });
const unreadable = (): BackendResult<never> => ({ ok: false, error: { code: 'transport', message: 'Could not load these sessions. Try again.' } });

/** How many tasks a page has, and how many nested or archived conversations. */
const pageSize = 20;

function byAge(a: WorkspaceSession, b: WorkspaceSession): number {
  if ((a.parentSessionId === undefined) !== (b.parentSessionId === undefined)) return a.parentSessionId === undefined ? -1 : 1;
  return (a.order ?? 0) - (b.order ?? 0) || a.id - b.id;
}
function byArchiving(a: WorkspaceSession, b: WorkspaceSession): number {
  return (a.archivedAt ?? '').localeCompare(b.archivedAt ?? '') || a.id - b.id;
}
/** Newer rows replace those with the same id. A row that is the same stays the same object. */
function merge(rows: readonly WorkspaceSession[], news: readonly WorkspaceSession[], order: typeof byAge): readonly WorkspaceSession[] {
  const all = new Map(rows.map(row => [row.id, row]));
  let changed = false;
  for (const row of news) {
    if (sameBackendData(all.get(row.id), row)) continue;
    all.set(row.id, row);
    changed = true;
  }
  return changed ? [...all.values()].sort(order) : rows;
}
function without(rows: readonly WorkspaceSession[], ids: ReadonlySet<number>): readonly WorkspaceSession[] {
  return rows.some(row => ids.has(row.id)) ? rows.filter(row => !ids.has(row.id)) : rows;
}

/**
 * The tasks of the sidebar and their conversations: one page of a list, kept
 * current by the rows that the engine sends when they change.
 *
 * A reply says how things were when it was made. Changes that arrived while it
 * was on its way are applied once more after it, so the last word is always the
 * engine's newest.
 */
export class WorkspaceOutline {
  private readonly page = signal<readonly WorkspaceTask[]>([]);
  private readonly known = signal<ReadonlyMap<number, TaskConversations>>(new Map());
  readonly tasks = this.page.asReadonly();
  readonly conversations = this.known.asReadonly();
  /** Where the list of tasks goes on. */
  readonly next = signal<string | null>(null);
  /** There are tasks before these. */
  readonly earlier = signal(false);

  private scope = '';
  private list: { readonly projectId: number | null; readonly state: 'active' | 'finished' } = { projectId: null, state: 'active' };
  private readonly reads = new Set<WorkspaceChange[]>();
  private pageRequest = 0;
  /** Counts replacements of the page. What was asked for an earlier one is dropped. */
  private generation = 0;

  constructor(private readonly api: Pick<WorkspaceApi, 'workspaceTasks' | 'workspaceSessions'>) {}

  task(id: number | null | undefined): WorkspaceTask | null { return this.page().find(task => task.id === id) ?? null; }
  /** An open or archived conversation, if it is known. */
  session(taskId: number, id: number): WorkspaceSession | null {
    const known = this.known().get(taskId);
    return known?.rows.find(row => row.id === id) ?? known?.archive.rows.find(row => row.id === id) ?? null;
  }

  clear(scope: string): void {
    this.page.set([]); this.known.set(new Map()); this.next.set(null); this.earlier.set(false);
    this.rebind(scope);
  }
  /** Keep the snapshot, but never let the old connection apply a reply or replay
   * changes into the new one. An empty scope leaves only cached rows available. */
  rebind(scope: string): void {
    this.generation++; this.scope = scope; this.reads.clear();
    for (const [id, known] of this.known()) {
      if (!known.older.loading && !known.archive.loading && ![...known.children.values()].some(pages => pages.loading)) continue;
      this.set(id, {
        ...known, older: { ...known.older, loading: false }, archive: { ...known.archive, loading: false },
        children: new Map([...known.children].map(([parent, pages]) => [parent, { ...pages, loading: false }])),
      });
    }
  }
  /** Show some of the tasks while the page they belong to is read. */
  narrow(tasks: readonly WorkspaceTask[], { projectId, state }: OutlineQuery): void {
    this.list = { projectId, state: state ?? 'active' };
    this.page.set(tasks);
    // Offline navigation can only filter the last page. Keep all its conversations
    // so going back to All projects restores them without a request.
    if (this.scope) {
      const kept = new Set(tasks.map(task => task.id));
      this.known.update(known => new Map([...known].filter(([id]) => kept.has(id))));
    }
    this.next.set(null); this.earlier.set(false);
  }

  /** Read a page and show it. Resolves with null if it is not wanted any more. */
  async show(query: OutlineQuery, wanted: (page: WorkspaceTaskPage) => boolean): Promise<BackendResult<WorkspaceTaskPage> | null> {
    const request = ++this.pageRequest;
    let applied = false;
    const reply = await this.during(() => this.api.workspaceTasks(this.scope, { ...query, limit: pageSize }), page => {
      // Session reads still belong to the displayed page if its replacement fails.
      this.generation++;
      const { items, nextCursor, earlier, state } = page;
      applied = true;
      const before = this.known();
      this.list = { projectId: query.projectId, state };
      this.page.update(page => {
        const old = new Map(page.map(task => [task.id, task]));
        const tasks = items.map(row => {
          const { sessions, ...task } = row, before = old.get(task.id);
          void sessions;
          return before && sameBackendData(before, task) ? before : task;
        });
        return tasks.length === page.length && tasks.every((task, index) => task === page[index]) ? page : tasks;
      });
      const conversations = new Map(items.map(task => [task.id, this.begin(task.sessions, before.get(task.id))]));
      if (before.size !== conversations.size || items.some(task => before.get(task.id) !== conversations.get(task.id))) this.known.set(conversations);
      this.next.set(nextCursor); this.earlier.set(earlier);
      for (const { id, sessions } of items) if (before.has(id)) this.renew(id, sessions);
    }, page => request === this.pageRequest && wanted(page));
    return !reply.ok || applied ? reply : null;
  }

  /** Read a conversation of a task on this page that is not known yet. */
  async include(taskId: number, sessionId: number): Promise<boolean> {
    await this.readTask(taskId, sessionId);
    return !!this.session(taskId, sessionId);
  }

  apply(change: WorkspaceChange): void {
    if (!change.tasks.length && !change.sessions.length && !change.gone.length) return;
    for (const missed of this.reads) missed.push(change);
    this.patch(change);
  }

  /** Make a change and show the row that it answers. */
  async during<T>(operation: () => Outcome<T>, apply: (value: T) => void, accept?: (value: T) => boolean): Outcome<T> {
    const missed: WorkspaceChange[] = [];
    this.reads.add(missed);
    try {
      const reply = await operation();
      // Replaying on a discarded reply would overwrite a newer page.
      if (reply.ok && this.reads.has(missed) && (!accept || accept(reply.value))) {
        apply(reply.value);
        for (const change of missed) this.patch(change);
      }
      return reply;
    } finally { this.reads.delete(missed); }
  }

  putTask(task: WorkspaceTask): void { this.placeTask(task, false); }
  putSession(session: WorkspaceSession): void { this.placeSession(session); }
  removeTask(id: number): void {
    if (!this.task(id)) return;
    this.page.update(tasks => tasks.filter(task => task.id !== id));
    this.known.update(known => { const next = new Map(known); next.delete(id); return next; });
  }
  removeSessions(ids: ReadonlySet<number>): void {
    for (const [taskId, known] of this.known()) {
      const rows = without(known.rows, ids), archived = without(known.archive.rows, ids);
      if (rows !== known.rows || archived !== known.archive.rows)
        this.set(taskId, { ...known, rows, archive: { ...known.archive, rows: archived } });
    }
  }

  /** The ids of older conversations at the top level that were not known before. */
  async loadOlder(taskId: number, limit: number): Promise<readonly number[]> {
    const before = new Set(this.known().get(taskId)?.rows.map(row => row.id));
    const page = await this.more(taskId, known => known.older, older => ({ older }),
      cursor => this.api.workspaceSessions(this.scope, { taskId, view: 'roots', limit: Math.min(100, limit), ...(cursor ? { cursor } : {}) }));
    return page?.items.filter(row => !before.has(row.id)).map(row => row.id) ?? [];
  }
  /** Nested conversations: the latest, or those before the ones that were read. */
  async loadChildren(taskId: number, parentSessionId: number): Promise<void> {
    await this.more(taskId, known => known.children.get(parentSessionId) ?? unread,
      nested(parentSessionId),
      cursor => this.api.workspaceSessions(this.scope, { taskId, view: 'children', parentSessionId, limit: pageSize, ...(cursor ? { cursor } : {}) }));
  }
  async loadArchive(taskId: number): Promise<void> {
    await this.more(taskId, known => known.archive, archived,
      cursor => this.api.workspaceSessions(this.scope, { taskId, view: 'archived', limit: pageSize, ...(cursor ? { cursor } : {}) }));
    const archive = this.known().get(taskId)?.archive;
    if (archive?.loaded && !archive.next && !archive.rows.length) this.update(taskId, known => ({ ...known, archive: { ...known.archive, exists: false } }));
  }

  private begin({ items, nextCursor, archived: exists }: WorkspaceTaskSessions, before?: TaskConversations): TaskConversations {
    const rows = items.filter(row => row.status !== 'archived').sort(byAge);
    const old = new Map([...before?.rows ?? [], ...before?.archive.rows ?? []].map(row => [row.id, row]));
    const same = (row: WorkspaceSession) => sameBackendData(old.get(row.id), row) ? old.get(row.id)! : row;
    const now = { rows: rows.map(same), archived: items.filter(row => row.status === 'archived').map(same) };
    const sameRows = (a: readonly WorkspaceSession[], b: readonly WorkspaceSession[]) => a.length === b.length && a.every((row, index) => row === b[index]);
    // A task whose conversations are the same is not shown anew.
    if (before && !before.children.size && !before.older.loading && !before.older.error && before.older.next === nextCursor &&
        !before.archive.loaded && !before.archive.loading && !before.archive.error && before.archive.exists === exists &&
        sameRows(before.rows, now.rows) && sameRows(before.archive.rows, now.archived)) return before;
    // What somebody opened beyond the page stays until it is read again.
    const shown = new Set(items.map(row => row.id)), kept: WorkspaceSession[] = [];
    for (const row of before?.rows ?? []) {
      const open = row.parentSessionId === undefined ? nextCursor !== null : shown.has(row.parentSessionId) && !!before?.children.get(row.parentSessionId)?.loaded;
      if (!open || shown.has(row.id)) continue;
      shown.add(row.id); kept.push(row);
    }
    const reach = kept.some(row => row.parentSessionId === undefined) ? before!.older.next : nextCursor;
    const archive = before?.archive.loaded ? before.archive : { ...unread, rows: [] };
    return {
      rows: merge(now.rows, kept, byAge), older: { ...unread, loaded: true, next: reach },
      children: new Map([...before?.children ?? []].filter(([parent, pages]) => pages.loaded && shown.has(parent))),
      archive: { ...archive, exists, rows: merge(now.archived, archive.rows.filter(row => !shown.has(row.id)), byArchiving) },
    };
  }

  /** Read again what stayed from before, once a page has been shown. */
  private renew(taskId: number, page: WorkspaceTaskSessions): void {
    const known = this.known().get(taskId), current = new Set(page.items.map(row => row.id));
    if (!known) return;
    const size = (rows: readonly WorkspaceSession[]) => ({ taskId, limit: Math.min(100, Math.max(pageSize, rows.length)) });
    const older = known.rows.filter(row => row.parentSessionId === undefined && !current.has(row.id));
    if (older.length && page.nextCursor)
      void this.readAgain({ ...size(older), view: 'roots', cursor: page.nextCursor }, older, older => ({ older }));
    for (const parentSessionId of known.children.keys()) {
      const rows = known.rows.filter(row => row.parentSessionId === parentSessionId);
      void this.readAgain({ ...size(rows), view: 'children', parentSessionId }, without(rows, current), nested(parentSessionId));
    }
    const { rows, loaded } = known.archive;
    if (loaded) void this.readAgain({ ...size(rows), view: 'archived' }, without(rows, current), archived);
  }

  /** The start of a list, in place of the rows it had. */
  private async readAgain(query: WorkspaceSessionQuery, old: readonly WorkspaceSession[], change: ListChange): Promise<void> {
    const generation = this.generation, { taskId } = query;
    const put = (pages: Pages) => this.update(taskId, known => ({ ...known, ...change(pages, known) }));
    const reply = await this.during(() => this.api.workspaceSessions(this.scope, query), ({ items, nextCursor }) => {
      const now = new Set(items.map(row => row.id)), gone = new Set(old.map(row => row.id).filter(id => !now.has(id)));
      this.update(taskId, known => query.view === 'archived'
        ? { ...known, archive: { ...known.archive, rows: without(known.archive.rows, gone) } } : { ...known, rows: without(known.rows, gone) });
      for (const row of items) this.placeSession(row);
      put({ ...unread, loaded: true, next: nextCursor });
    }, () => generation === this.generation).catch(unreadable);
    if (generation === this.generation && !reply.ok) put({ ...unread, error: reply.error.message });
  }

  /** Read on in one of a task's lists. */
  private async more(
    taskId: number, pagesOf: (known: TaskConversations) => Pages,
    patch: ListChange,
    read: (cursor: string | null) => Outcome<WorkspacePage<WorkspaceSession>>,
  ): Promise<WorkspacePage<WorkspaceSession> | null> {
    const known = this.known().get(taskId), pages = known && pagesOf(known);
    if (!this.scope || !pages || pages.loading || pages.loaded && !pages.next) return null;
    const generation = this.generation;
    const change = (next: Partial<Pages>) => this.update(taskId, known => ({ ...known, ...patch({ ...pagesOf(known), ...next }, known) }));
    change({ loading: true, error: null });
    const reply = await this.during(() => read(pages.next), ({ items, nextCursor }) => {
      for (const row of items) this.placeSession(row);
      change({ loading: false, loaded: true, next: nextCursor });
    }, () => generation === this.generation).catch(unreadable);
    if (generation !== this.generation) return null;
    if (!reply.ok) { change({ loading: false, error: reply.error.message }); return null; }
    return reply.value;
  }

  private patch(change: WorkspaceChange): void {
    for (const task of change.tasks) this.placeTask(task, true);
    for (const session of change.sessions) this.placeSession(session);
    if (change.gone.length) this.removeSessions(new Set(change.gone));
  }

  private placeTask(task: WorkspaceTask, read: boolean): void {
    const { projectId, state } = this.list;
    if ((task.state === 'finished') !== (state === 'finished') || projectId !== null && projectId !== task.projectId) {
      this.removeTask(task.id);
      return;
    }
    const tasks = this.page(), before = this.task(task.id);
    if (sameBackendData(before, task)) return;
    if (!before && !this.isOnPage(task)) return;
    this.page.set([...tasks.filter(row => row.id !== task.id), task].sort((a, b) => this.compare(a, b)));
    if (before) return;
    this.set(task.id, this.begin({ items: [], nextCursor: null, archived: false }));
    // One that came back has conversations from before.
    if (read) void this.readTask(task.id);
  }

  private async readTask(taskId: number, session?: number): Promise<void> {
    const generation = this.generation;
    const query = { ...this.list, task: taskId, limit: 1, ...(session === undefined ? {} : { session }) };
    await this.during(() => this.api.workspaceTasks(this.scope, query), page => {
      const found = page.items.find(task => task.id === taskId);
      if (!found) return;
      const now = this.begin(found.sessions);
      this.update(taskId, known => ({
        ...known, rows: merge(known.rows, now.rows, byAge),
        // Pages that were read since stay read.
        older: known.rows.length ? known.older : now.older,
        archive: { ...known.archive, exists: now.archive.exists, rows: merge(known.archive.rows, now.archive.rows, byArchiving) },
      }));
    }, () => generation === this.generation).catch(() => undefined);
  }

  private placeSession(row: WorkspaceSession): void {
    const archived = row.status === 'archived';
    this.update(row.taskId, known => {
      const { archive } = known, id = new Set([row.id]);
      const rows = archived ? without(known.rows, id) : merge(known.rows, [row], byAge);
      const old = archived ? merge(archive.rows, [row], byArchiving) : without(archive.rows, id);
      const exists = archived || (old.length > 0 || !archive.loaded || !!archive.next) && archive.exists;
      if (rows === known.rows && old === archive.rows && exists === archive.exists) return known;
      return { ...known, rows, archive: { ...archive, rows: old, exists } };
    });
  }

  private compare(a: WorkspaceTask, b: WorkspaceTask): number {
    return this.list.state === 'finished' ? (b.archivedAt ?? '').localeCompare(a.archivedAt ?? '') || b.id - a.id
      : a.position - b.position || a.id - b.id;
  }
  private isOnPage(task: WorkspaceTask): boolean {
    const tasks = this.page(), first = tasks[0], last = tasks.at(-1);
    return !(first && this.earlier() && this.compare(task, first) < 0) && !(last && this.next() && this.compare(task, last) > 0);
  }
  private set(taskId: number, conversations: TaskConversations): void {
    this.known.update(known => new Map(known).set(taskId, conversations));
  }
  private update(taskId: number, change: (known: TaskConversations) => TaskConversations): void {
    const known = this.known().get(taskId), next = known && change(known);
    if (next && next !== known) this.set(taskId, next);
  }
}
