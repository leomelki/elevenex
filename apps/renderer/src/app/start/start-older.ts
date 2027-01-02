import { firstValueFrom, filter, timeout, type Observable } from 'rxjs';
import type { BackendApi, BackendClientError, BackendResult, LeadLimits, StartReceipt, WorkspaceTask } from '@elevenex/shared';
import type { StartPlace } from './start-place';

export const uncertain = (error: BackendClientError): boolean => ['outcome-unknown', 'transport', 'timeout', 'stale-scope'].includes(error.code);

/** Why a start stopped. An uncertain step may have happened and is looked up before it is repeated. */
export class StartFailure extends Error {
  constructor(message: string, readonly uncertain = false) { super(message); }
}
function value<T>(reply: BackendResult<T>): T {
  if (reply.ok) return reply.value;
  throw new StartFailure(reply.error.message, uncertain(reply.error));
}

type Api = Pick<BackendApi, 'workspaceProject' | 'workspaceTask' | 'workspaceTaskRequest' | 'workspaceCreateTask' | 'workspaceSessions' |
  'workspaceLeads' | 'workspaceLead' | 'workspaceChangeLead' | 'sessionChatCommand'>;
/** Longest brief of these engines. Longer messages go to an ordinary conversation. */
const BRIEF = 4000;

/** Starts on an engine without `workspaceStart`: a task, its workspace, and then the message. Every step can be
 * repeated. What happened is looked up first, so nothing is created or sent twice. */
export class OlderStart {
  constructor(private readonly api: Api, private readonly tasks: Observable<WorkspaceTask>) {}

  /** A workspace with a conversation that has not begun, or has if an earlier try got that far. */
  async prepare(scope: string, requestId: string, text: string, place: StartPlace, repeated: boolean): Promise<StartReceipt> {
    if (place.kind !== 'project') throw new StartFailure('Choose a project to start in.');
    const repo = value(await this.api.workspaceProject(scope, place.id)).repositories.items[0];
    if (!repo) throw new StartFailure(`${place.name} has no repository. Choose another place to start.`);
    const known = repeated ? value(await this.api.workspaceTaskRequest(scope, { repoId: repo.id, requestId })).task : null;
    const name = Array.from(text.trim().split(/\r?\n/u)[0] ?? '').slice(0, 76).join('') || 'New task';
    const task = await this.ready(scope, known ?? value(await this.api.workspaceCreateTask(scope, { repoId: repo.id, name, requestId, mode: 'new' })));
    if (task.state !== 'ready') throw new StartFailure(task.setupIssue?.message ?? 'The workspace could not be prepared.');
    const session = value(await this.api.workspaceSessions(scope, { taskId: task.id, view: 'roots', limit: 1 })).items[0];
    if (!session) throw new StartFailure('The task has no conversation yet. Try again in a moment.', true);
    return { task: task.id, session: session.id, project: task.projectId, repo: task.repoId };
  }

  /** Hands over the message, to a lead where the engine has them. */
  async deliver(scope: string, { task, session }: StartReceipt, text: string, limits: LeadLimits): Promise<void> {
    const row = value(await this.api.workspaceSessions(scope, { taskId: task, view: 'roots', limit: 1 })).items.find(item => item.id === session);
    // Only a conversation that no agent was ever given can be deleted.
    if (row && !row.canDelete) return;
    if (text.length <= BRIEF && typeof this.api.workspaceLeads === 'function' && (await this.api.workspaceLeads(scope)).ok) {
      const reply = await this.api.workspaceChangeLead(scope, { task, revision: 0, requestId: crypto.randomUUID(), command: { action: 'start', session, brief: text, limits } });
      if (reply.ok || uncertain(reply.error) && (await this.api.workspaceLead(scope, task)).ok) return;
      throw new StartFailure(reply.error.message, uncertain(reply.error));
    }
    value(await this.api.sessionChatCommand(scope, { taskId: task, sessionId: session, action: { type: 'send', text, queue: false }, deliveryId: crypto.randomUUID() }));
  }

  /** Setup can end before the create reply. Listen before looking. */
  private async ready(scope: string, task: WorkspaceTask): Promise<WorkspaceTask> {
    if (task.state !== 'preparing') return task;
    const settled = firstValueFrom(this.tasks.pipe(filter(row => row.id === task.id && row.state !== 'preparing'), timeout(120_000)));
    settled.catch(() => undefined);
    const now = value(await this.api.workspaceTask(scope, task.id));
    if (now.state !== 'preparing') return now;
    try { return await settled; }
    catch { throw new StartFailure('The workspace still gets ready. Look again in a moment.', true); }
  }
}
