import {
  isWorkspacePriorityStatus,
  type BackendResult, type WorkspaceActivity, type WorkspaceChange, type WorkspacePage, type WorkspaceSession, type WorkspaceSessionQuery,
  type WorkspaceTask, type WorkspaceTaskPage, type WorkspaceTaskQuery, type WorkspaceTaskSessions, type WorkspaceWatch, type WorkspaceWatchEvent,
} from '@elevenex/shared';

export const previewStamp = '2026-10-26T12:30:00.000Z';
export function previewTask(id: number, projectId: number, name: string, branchName: string, more: Partial<WorkspaceTask> = {}): WorkspaceTask {
  return {
    id, projectId, repoId: projectId, name, branchName, stage: 'active', state: 'ready', position: 0, projectRepositoryCount: 1,
    projectName: projectId === 1 ? 'Payments' : 'Storefront', repoName: projectId === 1 ? 'payments-api' : 'storefront',
    archivedAt: null, updatedAt: previewStamp, ...more,
  };
}
export function previewSession(id: number, taskId: number, name: string, status: WorkspaceSession['status'] = 'done', more: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return { id, taskId, name, status, provider: 'codex', updatedAt: previewStamp, ...more };
}
const success = <T>(value: T): BackendResult<T> => ({ ok: true, value });

/** Tasks and conversations in memory, read and followed as the engine has it. */
export class WorkspaceRowsFixture {
  private taskRows: readonly WorkspaceTask[] = [];
  private sessionRows: readonly WorkspaceSession[] = [];
  private readonly receivers = new Set<(event: WorkspaceWatchEvent) => void>();
  private position = 0;

  /** Windows that follow what happens here. */
  get followers(): number { return this.receivers.size; }
  get tasks(): readonly WorkspaceTask[] { return this.taskRows; }
  set tasks(rows: readonly WorkspaceTask[]) {
    const before = this.taskRows;
    this.taskRows = rows;
    this.announce({ tasks: rows.filter(row => !before.includes(row)), activity: this.activity() });
  }
  get sessions(): readonly WorkspaceSession[] { return this.sessionRows; }
  set sessions(rows: readonly WorkspaceSession[]) {
    const before = this.sessionRows, ids = new Set(rows.map(row => row.id));
    this.sessionRows = rows;
    // The row above says how many there are below it.
    const parents = new Set([...rows.filter(row => !before.includes(row)), ...before.filter(row => !rows.includes(row))].map(row => row.parentSessionId));
    this.announce({
      sessions: rows.filter(row => !before.includes(row) || parents.has(row.id)).map(row => this.counted(row)),
      gone: before.filter(row => !ids.has(row.id)).map(row => row.id), activity: this.activity(),
    });
  }
  patchSession(id: number, patch: Partial<WorkspaceSession>): void {
    this.sessions = this.sessionRows.map(row => row.id === id ? { ...row, ...patch } : row);
  }
  patchTask(id: number, patch: Partial<WorkspaceTask>): void {
    this.tasks = this.taskRows.map(row => row.id === id ? { ...row, ...patch } : row);
  }

  /** The checkout of a task, which is told as soon as a window shows it. */
  git: ((taskId: number) => WorkspaceChange['git']) | null = null;
  follow(watch: WorkspaceWatch, receive: (event: WorkspaceWatchEvent) => void): { close(): void } {
    this.receivers.add(receive);
    if (watch.after !== this.at()) queueMicrotask(() => { if (this.receivers.has(receive)) receive({ type: 'change', change: this.change({ reset: true }) }); });
    const git = watch.task === undefined ? undefined : this.git?.(watch.task);
    if (git) queueMicrotask(() => { if (this.receivers.has(receive)) receive({ type: 'change', change: this.change({ git }) }); });
    return { close: () => { this.receivers.delete(receive); } };
  }
  announce(patch: Partial<WorkspaceChange>): void {
    this.position++;
    for (const receive of [...this.receivers]) receive({ type: 'change', change: this.change(patch) });
  }

  activity(): WorkspaceActivity {
    const projects: Record<string, { running: number; attention: number }> = {}, total = { running: 0, attention: 0 };
    for (const task of this.taskRows) {
      if (task.state === 'finished') continue;
      for (const session of this.sessionRows) {
        const count = session.taskId !== task.id ? null : session.status === 'running' ? 'running' : session.status === 'attention' || session.status === 'failed' ? 'attention' : null;
        if (!count) continue;
        (projects[task.projectId] ??= { running: 0, attention: 0 })[count]++;
        total[count]++;
      }
    }
    return { ...total, projects };
  }
  readTasks(query: WorkspaceTaskQuery): BackendResult<WorkspaceTaskPage> {
    const state = query.state ?? (this.taskRows.find(task => task.id === query.task)?.state === 'finished' ? 'finished' : 'active');
    const items = this.taskRows
      .filter(task => (query.projectId === null || task.projectId === query.projectId) && (task.state === 'finished') === (state === 'finished'))
      .map(task => ({ ...task, sessions: this.outline(task.id, task.id === query.task ? query.session : undefined) }));
    return success({ items, nextCursor: null, state, earlier: false, changes: this.at() });
  }
  /** The latest ones of a view, or those before the cursor, oldest first. */
  readSessions(query: WorkspaceSessionQuery): BackendResult<WorkspacePage<WorkspaceSession>> {
    const rows = this.sessionRows.filter(row => row.taskId === query.taskId && (row.status === 'archived') === (query.view === 'archived') &&
      (query.view === 'archived' || row.parentSessionId === (query.view === 'children' ? query.parentSessionId : undefined))).sort(byOrder);
    const end = query.cursor ? rows.findIndex(row => String(row.id) === query.cursor) : rows.length, start = Math.max(0, end - (query.limit ?? 20));
    return success({ items: rows.slice(start, end).map(row => this.counted(row)), nextCursor: start ? String(rows[start]!.id) : null });
  }

  private outline(taskId: number, asked?: number): WorkspaceTaskSessions {
    const roots = this.readSessions({ taskId, view: 'roots' }), all = this.sessionRows.filter(row => row.taskId === taskId);
    if (!roots.ok) return { items: [], nextCursor: null, archived: false };
    const ids = new Set(roots.value.items.map(row => row.id));
    const include = (row: WorkspaceSession | undefined): void => {
      if (!row || ids.has(row.id)) return;
      ids.add(row.id);
      include(all.find(parent => parent.id === row.parentSessionId));
    };
    for (const row of all) if (row.id === asked || isWorkspacePriorityStatus(row.status)) include(row);
    return { items: all.filter(row => ids.has(row.id)).map(row => this.counted(row)), nextCursor: roots.value.nextCursor, archived: all.some(row => row.status === 'archived') };
  }
  private counted(row: WorkspaceSession): WorkspaceSession {
    const childCount = this.sessionRows.filter(child => child.parentSessionId === row.id && child.status !== 'archived').length;
    return childCount ? { ...row, childCount } : row;
  }
  at(): string { return `preview:${this.position}`; }
  private change(patch: Partial<WorkspaceChange>): WorkspaceChange {
    return { at: this.at(), reset: false, projects: false, tasks: [], sessions: [], gone: [], terminals: [], apps: [], artefacts: [], opened: [], gitFailed: false, ...patch };
  }
}
function byOrder(a: WorkspaceSession, b: WorkspaceSession): number { return (a.order ?? 0) - (b.order ?? 0) || a.id - b.id; }
