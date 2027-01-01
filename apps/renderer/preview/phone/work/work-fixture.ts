import type { WorkspaceBranch, WorkspaceProject, WorkspaceRepository, WorkspaceSession, WorkspaceTaskRow } from '@elevenex/shared';
import { workspaceSession, workspaceTask } from '../../../src/app/testing/samples';
import { conversation } from '../phone-data';
import { PhoneFixture } from '../phone-fixture';

interface Call {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: Record<string, unknown>;
  readonly method: string;
  readonly original: () => Promise<Response>;
  readonly signal?: AbortSignal | null;
}

type Intercept = (call: Call) => Response | undefined | Promise<Response | undefined>;

export const response = (value: unknown) => Response.json(value);
export const problem = (message: string, status = 409) => Response.json({ code: 'changed', message }, { status });
export const accepted = () => response({ accepted: true });
export const branch = (name: string, patch: Partial<WorkspaceBranch> = {}): WorkspaceBranch => ({
  name, ref: 'refs/heads/' + name, current: false, isDefault: false, heldTaskName: null, defaultBase: 'main', ...patch,
});
export const repository = (projectId: number, name: string, id = projectId): WorkspaceRepository => ({
  id, name, projectId, path: '/code/' + name, defaultBase: 'main',
});
export const projectDetail = (project: WorkspaceProject, ...repos: WorkspaceRepository[]) => ({
  project, repositories: { items: repos, nextCursor: null },
});
export const projectsPage = (items: WorkspaceProject[], earlier = false, nextCursor: string | null = null) =>
  response({ items, earlier, nextCursor, changes: 'preview:0', activity: { attention: 0, running: 0, projects: {} } });

/** A per-test HTTP layer around the integrated phone gallery. Handlers receive
 * the actual scoped request. Unhandled paths use the gallery, never a network. */
export class WorkFixture {
  readonly phone = new PhoneFixture();
  readonly calls: Call[] = [];
  private readonly handlers = new Map<string, Intercept>();

  on(method: string, path: string, handle: Intercept): void { this.handlers.set(method + ' ' + path, handle); }
  writes(path: string): Call[] { return this.calls.filter(call => call.method !== 'GET' && call.path === path); }

  readonly fetch: typeof fetch = async (input, init) => {
    const original = () => this.phone.fetch(input, init);
    const url = new URL(String(input), location.origin);
    const match = /^\/phone\/preview-\d+\/api\/desktop-workspace(\/.*)$/.exec(url.pathname);
    if (!match) return original();
    const path = match[1]!, method = init?.method ?? 'GET';
    const call: Call = {
      path, method, query: url.searchParams, body: typeof init?.body === 'string' ? JSON.parse(init.body) : {},
      signal: init?.signal, original,
    };
    this.calls.push(call);
    const handler = this.handlers.get(method + ' ' + path);
    return handler && await handler(call) || original();
  };

  /** One task beyond the first page with a changeable, anchored outline. */
  task(sessions: readonly WorkspaceSession[], patch: Partial<WorkspaceTaskRow> = {}) {
    let task: WorkspaceTaskRow = {
      ...workspaceTask(71, { projectId: 3, projectName: 'Slate', repoId: 3, repoName: 'Slate', branchName: 'local/topic' }),
      sessions: { items: sessions, nextCursor: null, archived: false },
      ...patch,
    };
    const update = (patch: Partial<WorkspaceTaskRow>) => { task = { ...task, ...patch }; return response(task); };
    this.on('GET', '/tasks', ({ query }) => {
      if (query.get('task') !== String(task.id)) return;
      return response({ items: [task], state: task.state === 'finished' ? 'finished' : 'active',
        earlier: true, nextCursor: null, changes: 'preview:0' });
    });
    this.on('GET', '/tasks/' + task.id, () => response(task));
    this.on('POST', '/sessions', ({ body }) => {
      if (body['taskId'] !== task.id) return problem('Wrong task');
      const session = workspaceSession(905, task.id, { name: String(body['name'] ?? 'Session'), canDelete: true });
      update({ sessions: { ...task.sessions, items: [...task.sessions.items, session] } });
      const packet = conversation(session, [], 'ff12dc03-6a53-4675-96cd-08444ee1dbfe:1:0', true, false);
      const chat = '/tasks/' + task.id + '/sessions/' + session.id + '/chat';
      this.on('GET', chat, () => response(packet));
      this.on('GET', chat + '/events', ({ signal }) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('id: ' + packet.cursor + '\nevent: chat\ndata: ' +
              JSON.stringify({ after: null, page: packet }) + '\n\n'));
            signal?.addEventListener('abort', () => controller.close(), { once: true });
          },
        });
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      });
      return response(session);
    });
    return { update, row: () => task };
  }
}
