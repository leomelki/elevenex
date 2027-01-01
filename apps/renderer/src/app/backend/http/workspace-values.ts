import { isWorkspaceProjectImage, SESSION_CHAT_PROMPT_LIMIT, WORKSPACE_BRANCH_REF_LIMIT } from '@elevenex/shared';
import { parseAgentReference, parseAgentSelection, parseChildSummary, requestId } from '@elevenex/shared/backend-http';
import type {
  WorkspaceActivity,
  WorkspaceAppearance,
  WorkspacePage,
  WorkspaceProject,
  WorkspaceProjectActivity,
  WorkspaceProjectPage,
  WorkspaceProjectDetail,
  WorkspaceRepository,
  WorkspaceTask,
  WorkspaceTaskPage,
  WorkspaceTaskSetupIssue,
  WorkspaceSession,
  WorkspaceStage,
  WorkspaceGitSummary,
  WorkspaceCommitPreview,
  WorkspaceCommitSelection,
} from '@elevenex/shared';
import { invalidResponse } from './transport';

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw invalidResponse();
  return value as Record<string, unknown>;
}

export function text(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || value.length > max) throw invalidResponse();
  return value;
}

export function id(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw invalidResponse();
  return value;
}

export function nullable(value: unknown, max = 4096): string | null {
  return value === null ? null : text(value, max);
}

export function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw invalidResponse();
  return value;
}

export function stage(value: unknown): WorkspaceStage {
  if (value !== 'planned' && value !== 'active' && value !== 'waiting')
    throw invalidResponse();
  return value;
}

export function appearance(value: unknown): WorkspaceAppearance {
  const raw = object(value),
    look = raw['look'],
    hue = raw['hue'],
    image = raw['image'];
  if (image !== undefined && image !== null && !isWorkspaceProjectImage(image))
    throw invalidResponse();
  if (
    look !== undefined &&
    look !== 'letters' &&
    look !== 'emoji' &&
    look !== 'icon'
  )
    throw invalidResponse();
  if (
    hue !== undefined &&
    hue !== 'ocean' &&
    hue !== 'pine' &&
    hue !== 'plum' &&
    hue !== 'rust' &&
    hue !== 'steel' &&
    hue !== 'rose'
  )
    throw invalidResponse();
  return {
    ...(look === undefined ? {} : { look }),
    ...(hue === undefined ? {} : { hue }),
    ...(raw['emoji'] === undefined ? {} : { emoji: text(raw['emoji'], 64) }),
    ...(raw['icon'] === undefined ? {} : { icon: text(raw['icon'], 64) }),
    ...(image === undefined ? {} : { image }),
  };
}

/** One of these words. */
function word<const T extends string>(value: unknown, words: readonly T[]): T {
  const found = words.find(word => word === value);
  if (found === undefined) throw invalidResponse();
  return found;
}

export function list<T>(value: unknown, most: number, parse: (value: unknown) => T): readonly T[] {
  if (!Array.isArray(value) || value.length > most) throw invalidResponse();
  return value.map(parse);
}

/** The field if it was sent. */
export function optional<K extends string, T>(
  raw: Record<string, unknown>, name: K, parse: (value: unknown) => T,
): { readonly [name in K]?: T } {
  return raw[name] === undefined ? {} : { [name]: parse(raw[name]) } as { readonly [name in K]?: T };
}

/** Flags are sent only when they are set. */
function flag<K extends string>(raw: Record<string, unknown>, name: K): { readonly [name in K]?: true } {
  if (raw[name] === undefined || raw[name] === false) return {};
  if (raw[name] !== true) throw invalidResponse();
  return { [name]: true } as { readonly [name in K]?: true };
}

export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) throw invalidResponse();
  return value;
}

function project(value: unknown): WorkspaceProject {
  const raw = object(value);
  return {
    id: id(raw['id']),
    name: text(raw['name'], 100),
    agentInstructions: nullable(raw['agentInstructions'], 100000),
    ...(raw['appearance'] === undefined
      ? {}
      : { appearance: appearance(raw['appearance']) }),
  };
}

function projectActivity(value: unknown): WorkspaceProjectActivity {
  const raw = object(value);
  return { running: count(raw['running']), attention: count(raw['attention']) };
}

export function activity(value: unknown): WorkspaceActivity {
  const raw = object(value);
  const projects = Object.entries(object(raw['projects'])).map(([project, counts]) => [project, projectActivity(counts)] as const);
  return { ...projectActivity(raw), projects: Object.fromEntries(projects) };
}

export function parseWorkspaceProjectPage(value: unknown): WorkspaceProjectPage {
  const raw = object(value);
  return { ...parseWorkspacePage(raw, project), earlier: boolean(raw['earlier']), activity: activity(raw['activity']), changes: workspacePosition(raw['changes']) };
}

function repository(value: unknown): WorkspaceRepository {
  const raw = object(value);
  return {
    id: id(raw['id']),
    projectId: id(raw['projectId']),
    name: text(raw['name'], 256),
    path: text(raw['path']),
    defaultBase: nullable(raw['defaultBase'], WORKSPACE_BRANCH_REF_LIMIT),
  };
}

export function savedCommitId(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) throw invalidResponse();
  return value;
}

function setupIssue(value: unknown): WorkspaceTaskSetupIssue {
  const raw = object(value);
  return {
    code: word(raw['code'], ['external-checkout', 'branch-in-use', 'other']),
    message: required(raw['message'], 500),
    canUseSnapshot: boolean(raw['canUseSnapshot']),
    ...flag(raw, 'canExceedWorktreeLimit'),
    ...flag(raw, 'canUseSavedRef'),
    ...flag(raw, 'closeFailed'),
    ...optional(raw, 'savedCommit', savedCommitId),
    ...optional(raw, 'workspacePath', value => text(value)),
    ...optional(raw, 'workspaceRecovery', value => word(value, ['prepare', 'restore-branch', 'new-workspace'])),
  };
}

export function parseWorkspaceTask(value: unknown): WorkspaceTask {
  const raw = object(value);
  const position = raw['position'];
  if (typeof position !== 'number' || !Number.isFinite(position)) throw invalidResponse();
  return {
    id: id(raw['id']),
    repoId: id(raw['repoId']),
    projectId: id(raw['projectId']),
    name: text(raw['name'], 160),
    branchName: text(raw['branchName'], 240),
    stage: stage(raw['stage']),
    state: word(raw['state'], ['preparing', 'ready', 'failed', 'finishing', 'finished']),
    projectName: text(raw['projectName'], 100),
    repoName: text(raw['repoName'], 256),
    projectRepositoryCount: count(raw['projectRepositoryCount']),
    position,
    archivedAt: nullable(raw['archivedAt'], 64),
    updatedAt: text(raw['updatedAt'], 64),
    ...flag(raw, 'temporary'),
    ...optional(raw, 'setupStep', value => word(value, ['queued', 'fetching', 'waiting', 'checkout', 'sessions'])),
    ...optional(raw, 'setupIssue', setupIssue),
    ...optional(raw, 'keptWorkspace', value => {
      const kept = object(value);
      return { path: text(kept['path']), reason: text(kept['reason']) };
    }),
    ...optional(raw, 'start', value => {
      const start = object(value);
      return { requestId: requestId(start['requestId']), text: text(start['text'], SESSION_CHAT_PROMPT_LIMIT),
        state: word(start['state'], ['waiting', 'failed']), ...optional(start, 'message', value => text(value)) };
    }),
  };
}

/** Where the stream of changes goes on. */
export function workspacePosition(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w-]{1,64}:\d{1,16}$/.test(value)) throw invalidResponse();
  return value;
}
export function parseWorkspaceTaskPage(value: unknown): WorkspaceTaskPage {
  const raw = object(value);
  const page = parseWorkspacePage(raw, value => {
    const sessions = object(object(value)['sessions']), task = parseWorkspaceTask(value);
    const items = list(sessions['items'], 1000, session);
    if (items.some(item => item.taskId !== task.id)) throw invalidResponse();
    return { ...task, sessions: { items, nextCursor: cursor(sessions['nextCursor']), archived: boolean(sessions['archived']) } };
  });
  return { ...page, state: word(raw['state'], ['active', 'finished']), earlier: boolean(raw['earlier']), changes: workspacePosition(raw['changes']) };
}

export function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalidResponse();
  return value;
}

export function commitSelection(value: unknown): WorkspaceCommitSelection {
  const raw = object(value);
  const paths = (value: unknown): readonly string[] => {
    if (!Array.isArray(value) || value.length > 1000) throw invalidResponse();
    if (value.reduce((bytes: number, path: unknown) => bytes + (typeof path === 'string' ? path.length : 0), 0) > 65536) throw invalidResponse();
    return value.map(value => { const path = text(value, 4096); if (!path || path.includes('\0') || path.startsWith('/') || path.split('/').includes('..')) throw invalidResponse(); return path; });
  };
  return { includeUnstaged: boolean(raw['includeUnstaged']), excluded: paths(raw['excluded']), includedSecrets: paths(raw['includedSecrets']) };
}

export function commitPreview(value: unknown): WorkspaceCommitPreview {
  const raw = object(value), selected = object(raw['selected']);
  if (!Array.isArray(raw['items']) || raw['items'].length > 100 || !Array.isArray(raw['running']) || raw['running'].length > 20) throw invalidResponse();
  const revision = text(raw['revision'], 64), cursor = nullable(raw['nextCursor'], 9);
  if (!/^[a-f0-9]{64}$/.test(revision) || (cursor !== null && !/^[1-9]\d{0,8}$/.test(cursor))) throw invalidResponse();
  return { taskId: id(raw['taskId']), revision, nextCursor: cursor, total: count(raw['total']), matches: count(raw['matches']), unstaged: count(raw['unstaged']), running: raw['running'].map(name => text(name, 256)), ...(raw['runningCount'] === undefined ? {} : { runningCount: count(raw['runningCount']) }),
    selected: { files: count(selected['files']), add: count(selected['add']), del: count(selected['del']), staged: count(selected['staged']), unstaged: count(selected['unstaged']) },
    items: raw['items'].map(value => { const file = object(value); if (!['M','A','D','R','U'].includes(String(file['status'])) || (file['flag'] !== undefined && file['flag'] !== 'secrets')) throw invalidResponse(); return { path: text(file['path'], 4096), status: text(file['status'], 1), add: count(file['add']), del: count(file['del']), staged: boolean(file['staged']), ...(file['flag'] === 'secrets' ? { flag: 'secrets' as const } : {}) }; }),
  };
}

export function gitSummary(value: unknown): WorkspaceGitSummary {
  const raw = object(value);
  return {
    taskId: id(raw['taskId']),
    branch: text(raw['branch'], 240),
    upstream: nullable(raw['upstream'], 480),
    ahead: count(raw['ahead']),
    behind: count(raw['behind']),
    files: count(raw['files']),
    additions: count(raw['additions']),
    deletions: count(raw['deletions']),
    conflicted: boolean(raw['conflicted']),
    changesRevision: changesRevision(raw['changesRevision']),
    ...optional(raw, 'commitPhase', value => word(value, ['writing', 'committing', 'pushing'])),
  };
}

function changesRevision(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw invalidResponse();
  return value;
}

export function session(value: unknown): WorkspaceSession {
  const raw = object(value);
  const sessionId = id(raw['id']);
  const delegatedBy = optional(raw, 'delegatedBy', parseAgentReference);
  if (delegatedBy.delegatedBy?.sessionId === sessionId || raw['parentSessionId'] === sessionId) throw invalidResponse();
  return {
    id: sessionId,
    taskId: id(raw['taskId']),
    name: text(raw['name'], 160),
    status: word(raw['status'], ['queued', 'running', 'attention', 'failed', 'review', 'done', 'archived']),
    provider: text(raw['provider'], 64),
    updatedAt: text(raw['updatedAt'], 64),
    ...flag(raw, 'canDelete'),
    ...optional(raw, 'commandCount', count),
    ...optional(raw, 'archivedAt', value => text(value, 64)),
    ...optional(raw, 'parentSessionId', id),
    ...optional(raw, 'order', count),
    ...optional(raw, 'childCount', count),
    ...optional(raw, 'childSummary', parseChildSummary),
    ...optional(raw, 'activeChildAgents', value => archiveAgents(value, sessionId)),
    ...delegatedBy,
    ...optional(raw, 'agentSelection', parseAgentSelection),
    ...optional(raw, 'delegationDetail', value => text(value, 300)),
  };
}

export function archiveAgents(value: unknown, sessionId: number): readonly number[] {
  const ids = list(value, 1000, id);
  if (!ids.length || ids.includes(sessionId) || new Set(ids).size !== ids.length) throw invalidResponse();
  return ids;
}

/** Where a list goes on. Only the engine can read it. */
function cursor(value: unknown): string | null {
  if (value !== null && (typeof value !== 'string' || !/^[\w.:-]{1,64}$/.test(value))) throw invalidResponse();
  return value;
}

export function parseWorkspacePage<T>(value: unknown, parse: (value: unknown) => T): WorkspacePage<T> {
  const raw = object(value);
  return { items: list(raw['items'], 100, parse), nextCursor: cursor(raw['nextCursor']) };
}

export function detail(value: unknown): WorkspaceProjectDetail {
  const raw = object(value);
  const result = {
    project: project(raw['project']),
    repositories: parseWorkspacePage(raw['repositories'], repository),
  };
  if (
    result.repositories.items.some(
      (repo) => repo.projectId !== result.project.id,
    )
  )
    throw invalidResponse();
  return result;
}

export function accepted(value: unknown): { readonly accepted: true } {
  if (object(value)['accepted'] !== true) throw invalidResponse();
  return { accepted: true };
}

export function required(value: unknown, max: number): string {
  const result = text(value, max).trim();
  if (!result) throw new Error('A nonempty value is required.');
  return result;
}

export function query(value: unknown): { limit: number; cursor?: string } {
  const raw = object(value), limit = raw['limit'] === undefined ? 50 : id(raw['limit']);
  if (limit > 100) throw new Error('Page limit exceeds 100.');
  const after = raw['cursor'] === undefined ? null : cursor(raw['cursor']);
  return { limit, ...(after === null ? {} : { cursor: after }) };
}
