import type { SessionChatItem, SessionChatPage, SessionChatState, WorkspaceChange, WorkspaceSession, WorkspaceTask, WorkspaceTaskPage, WorkspaceTaskSessions } from '@elevenex/shared';

/** Complete values of the shared contracts for specs. A spec names only what it is about. */
export function chatState(patch: Partial<SessionChatState> = {}): SessionChatState {
  return {
    unseenCompletionAt: null, images: true, presets: [], presetDefault: { id: null, provider: 'codex', defaultIds: [], revision: '0'.repeat(64) },
    provider: 'codex', providers: [{ id: 'codex', label: 'Codex' }], providerLocked: false,
    controls: { plan: true, reasoning: true, fast: true }, fast: false, phase: 'idle', canInterrupt: false, canSteer: true, error: null,
    model: null, models: [], reasoning: null, plan: false, permissionMode: null, permissionModes: [],
    context: null, planUsage: null, modelQuota: null, queue: [], permission: null, question: null,
    work: { running: [], recent: [], totalRunning: 0 }, nativeAgentInspection: false, ...patch,
  };
}
export function chatItem(id: string, kind: SessionChatItem['kind'], text = '', patch: Partial<SessionChatItem> = {}): SessionChatItem {
  return { id, kind, text, timestamp: '2026-11-19T10:00:00.000Z', toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false, ...patch };
}
export function chatPage(patch: Partial<SessionChatPage> = {}): SessionChatPage {
  return { taskId: 1, sessionId: 2, cursor: 'c1', reset: true, leadingPrompt: null, items: [], events: [], before: null, next: null, state: chatState(), ...patch };
}
export function workspaceTask(id: number, patch: Partial<WorkspaceTask> = {}): WorkspaceTask {
  return {
    id, projectId: 1, repoId: 1, name: `Task ${id}`, branchName: `task-${id}`, stage: 'active', state: 'ready', position: 0,
    projectName: 'Project', repoName: 'repository', projectRepositoryCount: 1, archivedAt: null, updatedAt: '', ...patch,
  };
}
export function workspaceSession(id: number, taskId: number, patch: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return { id, taskId, name: `Session ${id}`, status: 'done', provider: 'codex', updatedAt: '', ...patch };
}
/** Tasks with their conversations, as the engine lists them. */
export function taskPage(rows: readonly (readonly [WorkspaceTask, readonly WorkspaceSession[], Partial<WorkspaceTaskSessions>?])[], patch: Partial<WorkspaceTaskPage> = {}): WorkspaceTaskPage {
  return {
    items: rows.map(([task, items, more]) => ({ ...task, sessions: { items, nextCursor: null, archived: false, ...more } })),
    nextCursor: null, state: 'active', earlier: false, changes: 'run:1', ...patch,
  };
}
export function workspaceChange(patch: Partial<WorkspaceChange> = {}): WorkspaceChange {
  return { at: 'run:2', reset: false, projects: false, tasks: [], sessions: [], gone: [], terminals: [], apps: [], artefacts: [], opened: [], gitFailed: false, ...patch };
}
