import { isWorkspaceProjectImage, WORKSPACE_ARCHIVE_AGENT_LIMIT, WORKSPACE_BRANCH_REF_LIMIT } from '@elevenex/shared';
import { parseAgentReference, parseAgentSelection, parseChildSummary } from '@elevenex/shared/backend-http';
import type {
  WorkspaceAppearance,
  WorkspaceRevision,
  WorkspacePage,
  WorkspaceProject,
  WorkspaceProjectActivity,
  WorkspaceProjectPage,
  WorkspaceProjectDetail,
  WorkspaceRepository,
  WorkspaceTask,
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

const capabilities = [
  'taskSearch', 'revisionWait', 'chatStream', 'taskApps', 'agentTerminals', 'taskArtefacts',
  'sessionPriority', 'sessionNesting', 'sessionNestingOrder', 'sessionArchiveHistory',
  'sessionArchive', 'sessionArchiveChildren', 'taskRequests', 'commitPanel', 'taskReview', 'projectImages',
] as const satisfies readonly (keyof WorkspaceRevision)[];

export function parseRevision(value: unknown): WorkspaceRevision {
  const response = object(value);
  if (response['version'] !== 1) throw invalidResponse();
  const revision = count(response['revision']);
  const parseOpens = (rawOpens: unknown) => {
    if (rawOpens !== undefined && (!Array.isArray(rawOpens) || rawOpens.length > 16)) throw invalidResponse();
    return Array.isArray(rawOpens) ? rawOpens.map(value => {
      const row = object(value);
      const runId = row['runId'];
      const eventRevision = count(row['revision']);
      if (typeof runId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(runId) || eventRevision > revision)
        throw invalidResponse();
      return { runId, revision: eventRevision, taskId: id(row['taskId']), sessionId: id(row['sessionId']) };
    }) : undefined;
  };
  const appOpens = parseOpens(response['appOpens']);
  const terminalOpens = parseOpens(response['terminalOpens']);
  const rawArtefacts = response['artefactChanges'];
  if (rawArtefacts !== undefined && (!Array.isArray(rawArtefacts) || rawArtefacts.length > 128)) throw invalidResponse();
  let previous = 0;
  const artefactChanges = rawArtefacts?.map(value => {
    const row = object(value);
    const change = count(row['revision']);
    if (change <= previous || change > revision) throw invalidResponse();
    previous = change;
    return { taskId: id(row['taskId']), revision: change };
  });
  const supported: Partial<Record<typeof capabilities[number], true>> = {};
  for (const capability of capabilities) {
    if (response[capability] === undefined) continue;
    if (response[capability] !== true) throw invalidResponse();
    supported[capability] = true;
  }
  return {
    revision, version: 1, ...supported,
    ...(terminalOpens?.length ? { terminalOpens } : {}),
    ...(appOpens?.length ? { appOpens } : {}),
    ...(artefactChanges?.length ? { artefactChanges } : {}),
  };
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

export function parseWorkspaceProjectPage(value: unknown): WorkspaceProjectPage {
  const raw = object(value);
  if (raw['totalActivity'] === undefined) return parseWorkspacePage(raw, project);
  return {
    ...parseWorkspacePage(raw, item => ({ ...project(item), activity: projectActivity(object(item)['activity']) })),
    totalActivity: projectActivity(raw['totalActivity']),
  };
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
  const raw = object(value), code = raw['code'];
  if (code !== 'external-checkout' && code !== 'branch-in-use' && code !== 'environment-busy' && code !== 'other') throw invalidResponse();
  const path = raw['workspacePath'];
  const recovery = raw['workspaceRecovery'];
  if (recovery !== undefined && recovery !== 'prepare' && recovery !== 'restore-branch' && recovery !== 'new-workspace') throw invalidResponse();
  if (path !== undefined && /[\0\r\n]/.test(text(path, 4096))) throw invalidResponse();
  if (raw['closeFailed'] !== undefined && raw['closeFailed'] !== true) throw invalidResponse();
  return {
    code,
    message: required(raw['message'], 500),
    canUseSnapshot: boolean(raw['canUseSnapshot']),
    ...(raw['closeFailed'] === true ? { closeFailed: true } : {}),
    ...(raw['canExceedWorktreeLimit'] === undefined ? {} : { canExceedWorktreeLimit: boolean(raw['canExceedWorktreeLimit']) }),
    ...(raw['savedCommit'] === undefined ? {} : { savedCommit: savedCommitId(raw['savedCommit']) }),
    ...(raw['canUseSavedRef'] === undefined ? {} : { canUseSavedRef: boolean(raw['canUseSavedRef']) }),
    ...(path === undefined ? {} : { workspacePath: text(path, 4096) }),
    ...(recovery === undefined ? {} : { workspaceRecovery: recovery }),
  };
}

export function parseWorkspaceTask(value: unknown): WorkspaceTask {
  const raw = object(value),
    state = raw['state'];
  if (
    state !== 'preparing' &&
    state !== 'ready' &&
    state !== 'failed' &&
    state !== 'finishing' &&
    state !== 'releasing' &&
    state !== 'released' &&
    state !== 'finished'
  )
    throw invalidResponse();
  if (raw['temporary'] !== undefined && raw['temporary'] !== true) throw invalidResponse();
  const setupStep = raw['setupStep'];
  if (setupStep !== undefined && setupStep !== 'queued' && setupStep !== 'fetching' && setupStep !== 'waiting' &&
    setupStep !== 'checkout' && setupStep !== 'sessions') throw invalidResponse();
  return {
    ...(raw['temporary'] === true ? { temporary: true as const } : {}),
    ...(raw['projectName'] === undefined
      ? {}
      : { projectName: text(raw['projectName'], 100) }),
    ...(raw['projectRepositoryCount'] === undefined
      ? {}
      : { projectRepositoryCount: id(raw['projectRepositoryCount']) }),
    ...(raw['repoName'] === undefined
      ? {}
      : { repoName: text(raw['repoName'], 256) }),
    id: id(raw['id']),
    repoId: id(raw['repoId']),
    projectId: id(raw['projectId']),
    name: text(raw['name'], 160),
    branchName: text(raw['branchName'], 240),
    state,
    ...(raw['setupIssue'] === undefined ? {} : { setupIssue: setupIssue(raw['setupIssue']) }),
    ...(setupStep === undefined ? {} : { setupStep }),
    stage: stage(raw['stage']),
    archivedAt: nullable(raw['archivedAt'], 64),
    updatedAt: text(raw['updatedAt'], 64),
  };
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
    ...(raw['commitPhase'] === undefined ? {} : { commitPhase: commitPhase(raw['commitPhase']) }),
    ...(raw['changesRevision'] === undefined ? {} : { changesRevision: changesRevision(raw['changesRevision']) }),
  };
}

function changesRevision(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw invalidResponse();
  return value;
}

function commitPhase(value: unknown): 'writing' | 'committing' | 'pushing' {
  if (value !== 'writing' && value !== 'committing' && value !== 'pushing') throw invalidResponse();
  return value;
}

export function session(value: unknown): WorkspaceSession {
  const raw = object(value);
  const sessionId = id(raw['id']), taskId = id(raw['taskId']);
  const delegatedBy = raw['delegatedBy'] === undefined ? undefined : parseAgentReference(raw['delegatedBy']);
  if (delegatedBy && (delegatedBy.sessionId === sessionId || delegatedBy.taskId !== taskId)) throw invalidResponse();
  if (raw['parentWaiting'] !== undefined && (raw['parentWaiting'] !== true || !delegatedBy)) throw invalidResponse();
  return {
    id: sessionId,
    taskId,
    repoId: id(raw['repoId']),
    name: text(raw['name'], 160),
    status: text(raw['status'], 64),
    ...(raw['turnStatus'] === undefined ? {} : { turnStatus: text(raw['turnStatus'], 64) }),
    ...(raw['commandCount'] === undefined ? {} : { commandCount: count(raw['commandCount']) }),
    provider: text(raw['provider'], 64),
    updatedAt: text(raw['updatedAt'], 64),
    ...(raw['canDelete'] === undefined ? {} : { canDelete: boolean(raw['canDelete']) }),
    ...(raw['parentSessionId'] === undefined ? {} : { parentSessionId: raw['parentSessionId'] === null ? null : id(raw['parentSessionId']) }),
    ...(raw['childCount'] === undefined ? {} : { childCount: count(raw['childCount']) }),
    ...(delegatedBy ? { delegatedBy } : {}),
    ...(raw['agentSelection'] === undefined ? {} : { agentSelection: parseAgentSelection(raw['agentSelection']) }),
    ...(raw['childSummary'] === undefined ? {} : { childSummary: parseChildSummary(raw['childSummary']) }),
    ...(raw['delegationDetail'] === undefined ? {} : { delegationDetail: text(raw['delegationDetail'], 300) }),
    ...(raw['parentWaiting'] === true ? { parentWaiting: true } : {}),
    ...(raw['activeChildAgents'] === undefined ? {} : { activeChildAgents: archiveAgents(raw['activeChildAgents'], sessionId) }),
    ...(raw['childStopRequired'] === undefined ? {} : { childStopRequired: boolean(raw['childStopRequired']) }),
  };
}

export function archiveAgents(value: unknown, sessionId: number): readonly number[] {
  if (!Array.isArray(value) || !value.length || value.length > WORKSPACE_ARCHIVE_AGENT_LIMIT) throw invalidResponse();
  const ids = value.map(id);
  if (ids.includes(sessionId) || new Set(ids).size !== ids.length) throw invalidResponse();
  return ids;
}

function validNestingCursor(value: string): boolean {
  return /^(0|[1-9]\d*):[1-9]\d*$/.test(value) && value.split(':').every(part => Number.isSafeInteger(Number(part)));
}

export function parseWorkspacePage<T>(
  value: unknown,
  map: (value: unknown) => T,
  nested = false,
): WorkspacePage<T> {
  const raw = object(value);
  if (!Array.isArray(raw['items']) || raw['items'].length > 100)
    throw invalidResponse();
  const cursor = nullable(raw['nextCursor'], nested ? 40 : 20);
  if (cursor !== null && !(nested ? validNestingCursor(cursor) : /^[1-9]\d*$/.test(cursor))) throw invalidResponse();
  return { items: raw['items'].map(map), nextCursor: cursor };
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

export function query(value: unknown, nested = false): { limit: number; cursor?: string } {
  const raw = object(value),
    limit = raw['limit'] === undefined ? 50 : id(raw['limit']);
  if (limit > 100) throw new Error('Page limit exceeds 100.');
  const cursor =
    raw['cursor'] === undefined ? undefined : required(raw['cursor'], nested ? 40 : 20);
  if (cursor && !(nested ? validNestingCursor(cursor) : /^[1-9]\d*$/.test(cursor))) throw new Error('Invalid cursor.');
  return { limit, ...(cursor === undefined ? {} : { cursor }) };
}
