import type { WorkspaceSession, WorkspaceTask } from '@elevenex/shared';
import type { TaskSession, TaskStage } from '../tasks';

export interface WorkspaceSelection {
  readonly scopeId: string;
  readonly taskId: number;
  readonly sessionId: number;
}

/** Persisted backend lifecycle is deliberately distinct from agent activity. */
export function workspaceTaskStage(task: WorkspaceTask): TaskStage {
  if (task.state === 'finished' || task.archivedAt) return 'closed';
  return task.stage;
}

export function workspaceAgentRow(session: WorkspaceSession): Partial<TaskSession> {
  return {
    ...(session.delegatedBy ? { kind: 'delegated', delegatedBy: session.delegatedBy, agentSelection: session.agentSelection,
      delegationDetail: session.delegationDetail } : {}),
    ...(session.childSummary ? { childSummary: session.childSummary } : {}),
    ...(session.activeChildAgents?.length ? { activeChildAgents: session.activeChildAgents } : {}),
  };
}
