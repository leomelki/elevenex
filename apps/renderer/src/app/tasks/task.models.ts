/** Renderer view models. Owners feed data and handle intents; these components never access the platform. */
import type { SessionAgentReference, SessionAgentSelection, SessionChildSummary } from '@elevenex/shared';
export type SessionStatus =
  | 'running'
  | 'attention'
  | 'review'
  | 'done'
  | 'failed'
  | 'queued';
export type TaskStage = 'planned' | 'active' | 'waiting' | 'closed';
export type ProjectHue = 'ocean' | 'pine' | 'plum' | 'rust' | 'steel' | 'rose';
export interface ProjectMark {
  readonly name: string;
  readonly logo?: string;
  readonly initials?: string;
  readonly emoji?: string;
  readonly icon?: string;
  readonly hue?: ProjectHue;
}
export interface Project extends ProjectMark {
  readonly id: string;
  readonly attention?: number;
  readonly running?: number;
  readonly muted?: boolean;
}
export interface ProjectActivity {
  readonly attention?: number;
  readonly running?: number;
  readonly muted?: boolean;
}
export type SummaryStatus = 'attention' | 'running' | 'review' | 'done';
export type StatusCounts = Readonly<Partial<Record<SummaryStatus, number>>>;
export interface TaskLink {
  readonly kind: 'pr' | 'ticket';
  readonly label: string;
  readonly state?: string;
  readonly href?: string;
}
export interface BranchInfo {
  readonly name: string;
  readonly ref?: string;
  readonly when?: string;
  readonly remote?: boolean;
  readonly remoteBranch?: string;
  readonly task?: string;
  readonly isDefault?: boolean;
}
export interface BranchRow extends BranchInfo {
  readonly kind: 'create' | 'branch' | 'invalid';
}
export interface Workspace {
  readonly name: string;
  readonly state: 'free' | 'used';
  readonly note?: string;
  readonly task?: string;
}
/** Repository identity supplied by the owning project feature. */
export interface Repo {
  readonly id?: string;
  readonly name: string;
  readonly short?: string;
  readonly hue?: ProjectHue;
  readonly path?: string;
  readonly base?: string;
}
/** Stable identities are required when repositories can be picked. */
export interface TaskRepository extends Repo { readonly id: string }
export interface TaskParentContext { readonly id?: string; readonly title: string; readonly branch?: string }
export interface CreatedTask {
  readonly repo?: string;
  readonly title: string;
  readonly branch: string;
  readonly existing: boolean;
  readonly base: string | null;
  readonly workspace: string;
}
export interface PlannedTask {
  readonly repo?: string;
  readonly title: string;
  readonly branch?: string;
  readonly existing?: boolean;
  readonly base?: string;
  readonly workspace: string;
}
/** Explicit earlier-session disclosure. New arrivals never displace revealed rows. */
export interface TaskSessionDisclosure {
  readonly taskId: string;
  readonly cap: number;
  readonly hiddenIds: readonly string[];
  /** Reveals, newest batch first. IDs keep selection/status updates in place. */
  readonly batches?: readonly (readonly string[])[];
}
export interface TaskSessionHistoryRequest {
  readonly taskId: string;
  readonly limit: number;
  /** A capped, unfiltered outline reveals newly loaded rows as a batch. */
  readonly cap: number | null;
}
export interface SessionMoveIntent { readonly sessionId: string; readonly parentSessionId: string | null }
export interface TaskSession {
  /** Supplied by the owner only when the engine permits deleting an unstarted session. */
  readonly canDelete?: boolean;
  /** False for older engines without append-ordered child pages. */
  readonly childrenAppendOrder?: boolean;
  readonly parentId?: string | null;
  readonly childCount?: number;
  readonly childSummary?: SessionChildSummary;
  readonly activeChildAgents?: readonly number[];
  readonly childStopRequired?: boolean;
  readonly childrenLoading?: boolean;
  readonly childrenError?: string | null;
  readonly moreChildren?: boolean;
  readonly earlierChildren?: boolean;
  readonly id: string;
  /** Retain the mounted row when a local creation receives its durable ID. */
  readonly renderId?: string;
  /** Local drafts cannot be archived, restored or used as session references. */
  readonly local?: boolean;
  /** Backend generation owning a connected session reference. */
  readonly mentionScope?: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly kind?: 'main' | 'fork' | 'side' | 'auto' | 'delegated' | 'native-agent';
  /** Provider states such as Stopped share the queued glyph but keep their own wording. */
  readonly nativeStatus?: string;
  readonly delegatedBy?: SessionAgentReference;
  readonly agentSelection?: SessionAgentSelection;
  readonly delegationDetail?: string;
  readonly parentWaiting?: true;
  readonly diff?: { readonly add: number; readonly del: number };
  readonly meta?: string;
  /**
   * Detached shell commands still running after the agent's turn. Independent of
   * `status`: the glyph describes the agent, this describes what it left running.
   */
  readonly commands?: number;
  readonly unread?: boolean;
  readonly fresh?: boolean;
}
export interface SubTask {
  readonly id: string;
  readonly title: string;
  readonly branch?: string;
  readonly parent?: string | null;
  readonly sessions?: readonly TaskSession[];
  readonly ready?: boolean;
  readonly merged?: boolean;
  readonly diff?: { readonly add: number; readonly del: number };
}
/**
 * A workspace that isn't simply ready (setting up, closing, needing setup).
 * The owner supplies the words; the row shows `label` in place of its session
 * counts and `description` in its tooltip.
 */
export interface TaskWorkspaceSignal {
  readonly tone: 'working' | 'attention' | 'quiet';
  readonly label: string;
  readonly description: string;
}
export interface TaskOutline {
  readonly canReview?: boolean;
  readonly id: string;
  readonly title: string;
  readonly temporary?: true;
  /** Omit while the workspace is ready. */
  readonly workspace?: TaskWorkspaceSignal;
  readonly sessions: readonly TaskSession[];
  /** Optional, independently paginated archived history supplied by the owner. */
  readonly archive?: TaskSessionArchive;
  /** The owner can append another history batch through Older. */
  readonly moreSessions?: boolean;
  readonly loadingOlderSessions?: boolean;
  readonly canAddSession?: boolean;
  readonly stage?: TaskStage;
  readonly project?: ProjectMark;
  readonly links?: readonly TaskLink[];
  readonly repo?: Repo | string;
  readonly subtasks?: readonly SubTask[];
  readonly fresh?: boolean;
  readonly collapsed?: boolean;
}
export interface TaskSessionArchive {
  readonly sessions: readonly TaskSession[];
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly more: boolean;
  readonly earlier: boolean;
}
export interface TaskContext {
  readonly project?: ProjectMark;
  readonly title: string;
  readonly branch?: string;
  readonly base?: string;
  readonly workspace?: {
    readonly state: 'setup' | 'ready';
    readonly step?: string;
  };
}
export interface PanelTab {
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  readonly badge?: boolean;
  readonly panelId?: string;
}
export interface GitState {
  readonly files?: number;
  readonly add?: number;
  readonly del?: number;
  readonly ahead?: number;
  readonly busy?: 'commit' | 'push' | 'merge';
  readonly busyLabel?: string;
  readonly mergeInto?: string;
  readonly job?: GitJob;
}
/** Supplied job data. The owner runs the job and opens the named helper session. */
export interface GitJobStep {
  readonly id: string;
  readonly status: SessionStatus;
  readonly label: string;
  readonly detail?: string;
  readonly short?: string;
  readonly session?: { readonly id: string; readonly title: string };
}
export interface GitJob {
  readonly id: string;
  readonly verb?: string;
  readonly noun?: string;
  readonly title?: string;
  readonly steps: readonly GitJobStep[];
  readonly waiting?: boolean;
  readonly open?: boolean;
  readonly note?: string;
}
export type GitAction =
  | 'commit'
  | 'push'
  | 'commit-push'
  | 'commit-pr'
  | 'push-pr'
  | 'push-new-name'
  | 'sync'
  | 'merge'
  | 'commit-merge'
  | 'merge-commit'
  | 'rebase-parent';
export interface CloseTaskIntent {
  readonly push: boolean;
  readonly moveTicket: boolean;
}
export const TASK_STAGE_LABELS: Readonly<Record<TaskStage, string>> = {
  planned: 'Planned',
  active: 'In progress',
  waiting: 'Waiting',
  closed: 'Closed',
};
export const SUMMARY_LABELS: Readonly<Record<SummaryStatus, string>> = {
  attention: 'Needs you',
  running: 'Running',
  review: 'New reply',
  done: 'Done',
};

/** Failed sessions belong in Needs you, without shuffling their original position. */
export function matchesSessionFilter(
  status: SessionStatus,
  filter: SessionStatus | null,
): boolean {
  return (
    !filter ||
    status === filter ||
    (filter === 'attention' && status === 'failed')
  );
}

/** Counts summarized children outside the current navigation window. */
export function unloadedChildCounts(rows: readonly TaskSession[]): ReadonlyMap<string, number> {
  const loaded = new Map<string, number>();
  const summaries = new Map(rows.filter(row => !!row.childSummary).map(row => [row.id, row.childSummary!]));
  for (const row of rows) {
    if (row.kind !== 'native-agent' && row.parentId && summaries.get(row.parentId)?.status === row.status)
      loaded.set(row.parentId, (loaded.get(row.parentId) ?? 0) + 1);
  }
  return new Map([...summaries].map(([id, summary]) => [id, Math.max(0, summary.count - (loaded.get(id) ?? 0))]));
}
