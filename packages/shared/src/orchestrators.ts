import type { TaskArtefactAddress } from './task-artefacts';

export const ORCHESTRATOR_PAGE_SIZE = 24;
export interface OrchestratorListQuery {
  /** Resolve one worker-to-orchestrator link outside the current page. */
  readonly sessionId?: number;
  readonly projectId: number | null;
  readonly after?: number;
  readonly needsYou?: boolean;
}
export interface OrchestratorSummary {
  readonly sessionId: number;
  readonly workspaceId: number;
  readonly repoId: number;
  readonly projectId: number;
  readonly repoName: string;
  readonly name: string;
  readonly status: string;
  readonly pendingQuestions: number;
  readonly unconfirmedReturns?: true;
}
export interface OrchestratorPage<T> {
  readonly items: readonly T[];
  readonly next: number | null;
}
export const ORCHESTRATOR_PROVIDERS = ['claude', 'codex', 'opencode', 'pi'] as const;
export interface OrchestratorCreate {
  readonly provider?: typeof ORCHESTRATOR_PROVIDERS[number];
  readonly repoId: number;
  readonly name: string;
  readonly requestId: string;
}
export interface OrchestratorWorkQuery {
  readonly sessionId: number;
  readonly tasksAfter?: number;
  readonly questionsAfter?: number;
  readonly answered?: boolean;
}
export interface OrchestratedTask {
  readonly id: number;
  readonly name: string;
  readonly state: string;
  readonly parentTaskId: number | null;
  readonly sessionId: number | null;
}
export interface OrchestratorQuestion {
  /** Snapshot of the worker that needs this decision, independent of the artefact author. */
  readonly source?: { readonly taskId: number; readonly sessionId: number; readonly name: string; readonly requestId?: string };
  readonly id: number;
  readonly question: string;
  readonly options: readonly string[];
  readonly recommendation: string | null;
  readonly artefact: Required<Pick<TaskArtefactAddress, 'taskId' | 'id' | 'revision'>>;
  readonly answer: string | null;
  readonly delivery: 'pending' | 'accepted' | 'failed' | 'unconfirmed' | null;
}
export interface OrchestratorWork {
  readonly pendingQuestions: number;
  /** Oldest outstanding deliveries first. Collecting a receipt advances this bounded window. */
  readonly unconfirmedReturns?: readonly { readonly assignmentId: number; readonly taskId: number; readonly sessionId: number; readonly name: string }[];
  readonly sessionId: number;
  readonly tasks: OrchestratorPage<OrchestratedTask>;
  readonly questions: OrchestratorPage<OrchestratorQuestion>;
}
export interface OrchestratorAnswer {
  readonly sessionId: number;
  readonly questionId: number;
  readonly answer: string;
}
