import type { WorkspaceCommitSelection } from './workspace-commit';
export * from './workspace-commit';
/** Bounded workspace resources. IDs belong to the backend scope that supplied them. */
export interface WorkspacePage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}
export interface WorkspacePageQuery {
  readonly limit?: number;
  readonly cursor?: string;
}
export interface WorkspaceProject {
  readonly id: number;
  readonly name: string;
  readonly agentInstructions: string | null;
  readonly appearance?: WorkspaceAppearance;
}
export interface WorkspaceProjectActivity {
  readonly running: number;
  readonly attention: number;
}
/** In all projects that are not archived, and by id in those where something goes on. */
export interface WorkspaceActivity extends WorkspaceProjectActivity {
  readonly projects: Readonly<Record<string, WorkspaceProjectActivity>>;
}
export interface WorkspaceProjectPage extends WorkspacePage<WorkspaceProject> {
  /** There are projects before these. */
  readonly earlier: boolean;
  readonly activity: WorkspaceActivity;
  /** Where the stream of changes goes on from here. */
  readonly changes: string;
}
export interface WorkspaceProjectQuery extends WorkspacePageQuery {
  /** Show the part of the list that has this project. */
  readonly project?: number;
}
export interface WorkspaceRepository {
  readonly id: number;
  readonly projectId: number;
  readonly name: string;
  readonly path: string;
  readonly defaultBase: string | null;
}
export interface WorkspaceProjectDetail {
  readonly project: WorkspaceProject;
  readonly repositories: WorkspacePage<WorkspaceRepository>;
}
export interface WorkspaceTask {
  readonly id: number;
  readonly projectId: number;
  readonly repoId: number;
  readonly name: string;
  /** Empty while the checkout is detached. */
  readonly branchName: string;
  readonly stage: WorkspaceStage;
  readonly state: 'preparing' | 'ready' | 'failed' | 'finishing' | 'finished';
  /** Where preparing is, or where it stopped. */
  readonly setupStep?: WorkspaceTaskSetupStep;
  readonly setupIssue?: WorkspaceTaskSetupIssue;
  /** The creating agent may close this task after collecting its result. */
  readonly temporary?: true;
  readonly projectName: string;
  readonly repoName: string;
  readonly projectRepositoryCount: number;
  /** Open tasks are listed by this and then by id, smallest first. */
  readonly position: number;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
  /** A closed task whose files were kept, because they exist nowhere else. */
  readonly keptWorkspace?: { readonly path: string; readonly reason: string };
}
/**
 * Setup runs in this order: `queued` (accepted, not started), `fetching`
 * (refreshing the base from its remote), `waiting` (checkout work is serialized
 * per repository), `checkout` (reserving and checking out the workspace), then
 * `sessions` (restoring or opening conversations).
 */
export type WorkspaceTaskSetupStep = 'queued' | 'fetching' | 'waiting' | 'checkout' | 'sessions';
export type WorkspaceTaskRecovery = 'use-existing' | 'snapshot' | 'exceed-worktree-limit' | 'restore-branch' | 'new-workspace' | 'use-saved-ref';
export interface WorkspaceTaskSetupIssue {
  readonly code: 'external-checkout' | 'branch-in-use' | 'other';
  readonly message: string;
  readonly workspacePath?: string;
  readonly canUseSnapshot: boolean;
  readonly canExceedWorktreeLimit?: boolean;
  /** The base refresh failed; the message names the saved revision and its age. */
  readonly canUseSavedRef?: boolean;
  /** Full identity of the offered base. */
  readonly savedCommit?: string;
  /** Cleanup failed during close. Use the close flow to retry. */
  readonly closeFailed?: true;
  /** What an ordinary retry cannot do, or `prepare` if it can. */
  readonly workspaceRecovery?: 'prepare' | 'restore-branch' | 'new-workspace';
}
export type WorkspaceSessionStatus = 'queued' | 'running' | 'attention' | 'failed' | 'review' | 'done' | 'archived';
export interface WorkspaceSession {
  readonly id: number;
  readonly taskId: number;
  readonly name: string;
  /** What the agent does. Detached commands are counted apart. */
  readonly status: WorkspaceSessionStatus;
  /** Detached shell commands still running, whatever the status. */
  readonly commandCount?: number;
  readonly provider: string;
  readonly updatedAt: string;
  readonly archivedAt?: string;
  /** Never given to an agent. Any other can only be archived. */
  readonly canDelete?: true;
  readonly parentSessionId?: number;
  /** Among those with the same parent, smallest first. */
  readonly order?: number;
  readonly childCount?: number;
  readonly childSummary?: import('./session-agents').SessionChildSummary;
  /** Nested conversations that archiving the group would stop. */
  readonly activeChildAgents?: readonly number[];
  readonly delegatedBy?: import('./session-agents').SessionAgentReference;
  readonly agentSelection?: import('./session-agents').SessionAgentSelection;
  readonly delegationDetail?: string;
}
/** The latest conversations at the top level, whatever needs a person at any
 * level, the one that was asked for, and the parents of all these. */
export interface WorkspaceTaskSessions {
  readonly items: readonly WorkspaceSession[];
  /** Where the `roots` view goes on. */
  readonly nextCursor: string | null;
  /** There are archived ones. */
  readonly archived: boolean;
}
export type WorkspaceTaskRow = WorkspaceTask & { readonly sessions: WorkspaceTaskSessions };
export interface WorkspaceTaskPage extends WorkspacePage<WorkspaceTaskRow> {
  readonly state: 'active' | 'finished';
  /** There are tasks before these. */
  readonly earlier: boolean;
  /** Where the stream of changes goes on from here. */
  readonly changes: string;
}
export interface WorkspaceTaskQuery extends WorkspacePageQuery {
  readonly projectId: number | null;
  /** Without it, the list that `task` is in. */
  readonly state?: 'active' | 'finished';
  /** Show the part of the list that has this task, if it is in it. */
  readonly task?: number;
  /** A conversation of that task to include, wherever it is. */
  readonly session?: number;
}
/** Metadata-only typeahead, bounded independently of sidebar task and session windows. */
export interface WorkspaceTaskSearch {
  readonly projectId: number | null;
  readonly query: string;
  readonly state: 'active' | 'finished';
}
export type WorkspaceTaskMatch = Pick<WorkspaceTask, 'id' | 'projectId' | 'name' | 'branchName'>;
/** A conversation at any depth, with enough context to open it directly. */
export interface WorkspaceThread {
  readonly session: WorkspaceSession;
  readonly task: WorkspaceTaskMatch & Pick<WorkspaceTask, 'projectName'>;
}
/** Directory pages sort by newest update, then highest session ID. Follow nextCursor
 * even on a short or empty page, since each search examines a bounded window.
 * Exact lookups return active matches in request order with nextCursor null. */
export type WorkspaceThreadPage = WorkspacePage<WorkspaceThread>;
/** One to eight distinct positive safe session IDs, sent as period-separated decimals.
 * Use without search or paging parameters. Missing and archived work is omitted. */
export interface WorkspaceThreadLookup {
  readonly view: 'all';
  readonly ids: readonly number[];
}
/** Reuse cursors only within the same view and search. Limit defaults to 50 (1–100). */
export interface WorkspaceThreadQuery extends WorkspacePageQuery {
  /** All active sessions, a status subset, or archived sessions and finished tasks.
   * Running includes queued. Attention includes failures. Unread adds review to attention. */
  readonly view: 'all' | 'running' | 'attention' | 'unread' | 'archived';
  /** Case-insensitive words in conversation, project, task, branch or provider. Max 640 UTF-8 bytes. */
  readonly query?: string;
}
export function isWorkspacePriorityStatus(status: string): boolean {
  return status === 'running' || status === 'attention' || status === 'review' || status === 'failed';
}
/** The latest ones of a view, or those before the cursor. Within a page the oldest comes first. */
export type WorkspaceSessionQuery = WorkspacePageQuery & { readonly taskId: number } & (
  | { readonly view: 'roots' | 'archived' }
  | { readonly view: 'children'; readonly parentSessionId: number }
);
export interface WorkspaceCreateProject {
  readonly name: string;
  readonly path: string;
  readonly additionalPaths?: readonly string[];
  /** How each folder comes to be, matched to path + additionalPaths. */
  readonly repositorySetup?: readonly WorkspaceRepositorySetup[];
  readonly appearance?: WorkspaceAppearance;
}
export interface WorkspaceRepositorySetup {
  readonly path: string;
  readonly clone?: string;
  readonly initialize?: boolean;
}
export interface WorkspaceCreateTask {
  readonly repoId: number;
  readonly name: string;
  readonly requestId: string;
  readonly branchName?: string;
  readonly baseRef?: string;
  readonly mode?: 'new' | 'existing';
}
export interface WorkspaceCreateSession {
  readonly taskId: number;
  readonly name?: string;
}
export interface WorkspaceRenameTask {
  readonly taskId: number;
  readonly name: string;
}
export interface WorkspaceFinishTask {
  readonly taskId: number;
  readonly confirmStop: boolean;
  readonly confirmedApps?: number;
}
export interface WorkspaceUpdateProject {
  readonly projectId: number;
  readonly name?: string;
  readonly agentInstructions?: string;
  readonly appearance?: WorkspaceAppearance;
}
export type WorkspaceStage = 'planned' | 'active' | 'waiting';
export interface WorkspaceAppearance {
  readonly look?: 'letters' | 'emoji' | 'icon';
  readonly hue?: 'ocean' | 'pine' | 'plum' | 'rust' | 'steel' | 'rose';
  readonly emoji?: string;
  readonly icon?: string;
  /** Normalized PNG data URL. Omit to preserve the image on update, or pass null to remove it. */
  readonly image?: string | null;
}
export const WORKSPACE_BRANCH_NAME_LIMIT = 240;
export const WORKSPACE_BRANCH_REF_LIMIT = WORKSPACE_BRANCH_NAME_LIMIT + 'refs/remotes/'.length;

export interface WorkspaceBranchQuery {
  readonly repoId: number;
  readonly query?: string;
  readonly limit?: number;
  /** Also return remote-tracking refs and unambiguous branch identities. */
  readonly includeRemote?: boolean;
}
export interface WorkspaceBranch {
  readonly name: string;
  readonly ref?: string;
  /** The local branch name that an existing-branch task would use. */
  readonly remoteBranch?: string;
  readonly current: boolean;
  readonly isDefault: boolean;
  readonly defaultBase: string | null;
  readonly heldTaskName: string | null;
}
export interface WorkspaceFolderQuery {
  readonly query: string;
  readonly limit?: number;
}
export interface WorkspaceFolder {
  readonly path: string;
  readonly name: string;
  readonly git: string | null;
  readonly dir: boolean;
  readonly clone?: string;
}
export interface WorkspaceSetStage {
  readonly taskId: number;
  readonly stage: WorkspaceStage;
}

export interface WorkspaceAddRepository {
  readonly projectId: number;
  readonly path: string;
}
export interface WorkspaceGitSummary {
  readonly taskId: number;
  readonly branch: string;
  readonly upstream: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  readonly conflicted: boolean;
  readonly commitPhase?: 'writing' | 'committing' | 'pushing';
  /** Opaque local HEAD/index/worktree version, independent of upstream activity. */
  readonly changesRevision: string;
}
export type WorkspaceGitAction = { readonly taskId: number } & (
  | { readonly type: 'commit'; readonly message: string; readonly selection?: WorkspaceCommitSelection; readonly revision?: string; readonly push?: boolean }
  | { readonly type: 'push' | 'sync' }
  | { readonly type: 'rename-branch'; readonly branchName: string }
);
export interface WorkspaceClosePreview {
  readonly taskId: number;
  readonly sessions: number;
  readonly running: number;
  readonly terminals: number;
  readonly actions: number;
  readonly apps: number;
  readonly unpushed: number;
  readonly uncommitted: number;
}

export interface WorkspaceArchiveSession {
  readonly taskId: number;
  readonly sessionId: number;
  readonly confirmStop: boolean;
  /** Archive the session's nested conversations. */
  readonly includeChildren?: boolean;
  /** Explicitly approved currently running delegated children, verified again by the engine. */
  readonly stopAgents?: readonly number[];
}
export interface WorkspaceDeleteSession {
  readonly taskId: number;
  readonly sessionId: number;
}
export interface WorkspaceRestoreSession {
  readonly taskId: number;
  readonly sessionId: number;
}

export interface WorkspaceMoveSession {
  readonly taskId: number;
  readonly sessionId: number;
  readonly parentSessionId: number | null;
}

/** What happened in the workspace since the change before it. What is left out has not changed. */
export interface WorkspaceChange {
  readonly leads?: readonly number[];
  /** Where the stream goes on after this change: the run of the engine, a colon
   * and a number that only grows. */
  readonly at: string;
  /** Something may have been missed: read everything again. */
  readonly reset: boolean;
  /** The list of projects, or what is shown of one. */
  readonly projects: boolean;
  readonly activity?: WorkspaceActivity;
  /** Rows as they are now, whether or not a window shows them. */
  readonly tasks: readonly WorkspaceTask[];
  readonly sessions: readonly WorkspaceSession[];
  /** Conversations that were deleted. */
  readonly gone: readonly number[];
  /** Tasks whose terminals, apps or documents changed. */
  readonly terminals: readonly number[];
  readonly apps: readonly number[];
  readonly artefacts: readonly number[];
  /** Terminals that agents opened just now in the task that the window shows. */
  readonly opened: readonly WorkspaceOpenedTerminal[];
  /** The checkout of the task that the window shows. */
  readonly git?: WorkspaceGitSummary;
  readonly gitFailed: boolean;
  /** What the agents of the goal that the window shows are doing now. Replaces
   * what was told before; an agent that is not named is not working. */
  readonly doing?: readonly WorkspaceDoing[];
}
export interface WorkspaceDoing {
  readonly session: number;
  readonly detail: string;
}
export interface WorkspaceOpenedTerminal {
  readonly runId: string;
  readonly taskId: number;
  readonly sessionId: number;
}
/** What a window follows. */
export interface WorkspaceWatch {
  /** `changes` of a page, or `at` of the last change. */
  readonly after: string;
  /** The task that the window shows. */
  readonly task?: number;
}
export type WorkspaceWatchEvent =
  | { readonly type: 'change'; readonly change: WorkspaceChange }
  | { readonly type: 'reconnecting' }
  /** Trying again would not help. */
  | { readonly type: 'closed'; readonly error: import('./backend-client').BackendClientError };
