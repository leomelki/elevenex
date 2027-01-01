import type { WorkspaceSession, WorkspaceTaskRow, WorkspaceThread, WorkspaceThreadPage } from '@elevenex/shared';
import { workspaceSession, workspaceTask } from '../../src/app/testing/samples';
import { archived, projects } from './phone-data';

/** The last task and its children are outside the ordinary workspace page. */
export function olderTasks(): WorkspaceTaskRow[] {
  return Array.from({ length: 320 }, (_, index) => {
    const id = 1000 + index, project = projects[index % projects.length]!;
    const updatedAt = new Date(Date.now() - (400 + index) * 60_000).toISOString();
    const hidden = index === 319;
    const task = workspaceTask(id, {
      projectId: project.id, projectName: project.name, position: 100 + index, updatedAt,
      name: hidden ? 'Trail downloads' : 'Map region ' + (index + 1),
      branchName: hidden ? 'maps/cedar-pass' : 'regions/east-' + (index + 1),
    });
    const root = workspaceSession(2000 + index, id, {
      name: hidden ? 'Plan the offline pack' : 'Verify road labels for region ' + (index + 1),
      updatedAt, status: 'done', childCount: hidden ? 2 : 0,
    });
    const child = (session: number, name: string, status: WorkspaceSession['status'], order: number) =>
      workspaceSession(session, id, { name, status, parentSessionId: root.id, order, provider: 'codex', updatedAt });
    return { ...task, sessions: { archived: false, nextCursor: null,
      items: hidden ? [root, child(3001, 'Juniper', 'attention', 0), child(3002, 'Rowan', 'running', 1)] : [root] } };
  });
}

export class ThreadFixture {
  readonly requests: string[] = [];
  cancelled = 0;
  legacy = false;
  fail = false;
  hold = false;
  private resume?: () => void;

  release(): void { this.hold = false; this.resume?.(); }

  async read(tasks: readonly WorkspaceTaskRow[], query: URLSearchParams, signal?: AbortSignal | null): Promise<Response> {
    this.requests.push(query.toString());
    if (this.legacy) return new Response(null, { status: 404 });
    if (this.fail) return Response.json({ message: 'Couldn’t load conversations.' }, { status: 500 });
    const view = query.get('view'), cursor = query.get('cursor'), limit = Number(query.get('limit')) || 50;
    const words = query.get('query')?.toLowerCase().trim().split(/\s+/) ?? [];
    const rows: WorkspaceThread[] = [];
    for (const { id, name, projectId, projectName, branchName, sessions } of tasks) {
      for (const session of id === archived.taskId ? [...sessions.items, archived] : sessions.items) {
        const status = session.status;
        if ((view === 'archived') !== (status === 'archived') ||
            view === 'attention' && !['attention', 'failed'].includes(status) ||
            view === 'unread' && !['attention', 'failed', 'review'].includes(status) ||
            view === 'running' && !['running', 'queued'].includes(status)) continue;
        const haystack = [session.name, name, projectName, branchName, session.provider].join(' ').toLowerCase();
        if (words.every(word => haystack.includes(word))) rows.push({ session, task: { id, name, projectId, projectName, branchName } });
      }
    }
    rows.sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt) || b.session.id - a.session.id);
    const start = Number(cursor?.split('.')[0] ?? 0);
    const sparse = !cursor && tasks.length > 300 && words.length > 0;
    const end = sparse ? start : start + limit;
    const page: WorkspaceThreadPage = {
      items: rows.slice(start, end), nextCursor: sparse || end < rows.length ? end + '.' + 'b'.repeat(64) : null,
    };
    if (this.hold) {
      await new Promise<void>(resolve => {
        const abort = () => { this.cancelled++; resolve(); };
        this.resume = () => { signal?.removeEventListener('abort', abort); resolve(); };
        signal?.addEventListener('abort', abort, { once: true });
      });
      signal?.throwIfAborted();
    }
    return Response.json(page);
  }
}
