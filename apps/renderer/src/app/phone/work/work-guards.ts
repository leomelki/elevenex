import type {
  BackendApi, BackendResult, LeadPage, SessionChatAction, SessionChatPage, SessionChatPreset, SessionChatState,
  SessionChatTarget, WorkspaceBranch, WorkspaceCreateTask, WorkspaceTask,
} from '@elevenex/shared';
import { sameBackendData } from '../../backend/same-backend-data';
import { shortBranchName, validBranchName } from '../../tasks';
import type { AgentChoice, SavedStart } from './start-draft';

/** The task-specific Desk read pins its owner even beyond the first page. */
export function ownerOf(page: LeadPage, taskId: number) {
  return [...page.items, ...page.pinned ?? []].find(card =>
    card.task === taskId || card.children.some(child => child.task === taskId)) ??
    page.closed?.find(card => card.task === taskId);
}

export function checked<T>(reply: BackendResult<T>): T {
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.value;
}

export function branchIdentity(row: WorkspaceBranch): string {
  return row.ref ?? row.name;
}

/** Never silently downgrade a missing ref to a short name (or to a new branch). */
export async function verifyBranch(api: BackendApi, scope: string, input: WorkspaceCreateTask): Promise<void> {
  const { mode, branchName, baseRef, repoId } = input;
  if (mode === 'existing' && (!branchName || baseRef)) throw new Error('Choose an existing branch.');
  if (mode !== 'existing' && branchName && (!validBranchName(branchName) || branchName.startsWith('refs/'))) {
    throw new Error('Use a valid name for the new branch.');
  }
  const exact = mode === 'existing' ? branchName : baseRef;
  if (!branchName && !exact) return;
  // The host ranks the displayed name. Only a full ref can distinguish a
  // local branch called origin/topic from the matching remote branch.
  const find = async (query: string) => checked(await api.workspaceBranches(scope, {
    repoId, query: shortBranchName(query), includeRemote: true, limit: 50,
  }));
  const [matches, collisions] = await Promise.all([
    exact ? find(exact) : [], branchName && mode !== 'existing' ? find(branchName) : [],
  ]);
  if (exact) {
    const row = matches.find(item => branchIdentity(item) === exact);
    if (!row) throw new Error('That branch changed or disappeared. Choose it again.');
    if (mode === 'existing' && row.heldTaskName) throw new Error('This branch is now in use by ' + row.heldTaskName + '.');
  }
  if (collisions.some(row => row.name === branchName || row.remoteBranch === branchName)) {
    throw new Error('That branch already exists. Choose it or give the new branch another name.');
  }
}

export function matchesStart(start: SavedStart, task: WorkspaceTask): boolean {
  return task.repoId === start.input.repoId && task.projectId === start.projectId &&
    (start.taskId === undefined || start.taskId === task.id);
}

export async function agentPage(api: BackendApi, scope: string, target: SessionChatTarget, signal: AbortSignal): Promise<SessionChatPage> {
  const requestId = crypto.randomUUID();
  const cancel = () => { void api.sessionChatCancel(scope, requestId); };
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const page = checked(await api.sessionChatRead(scope, { ...target, requestId }));
    signal.throwIfAborted();
    if (page.taskId !== target.taskId || page.sessionId !== target.sessionId) throw new Error('This conversation changed.');
    return page;
  } finally { signal.removeEventListener('abort', cancel); }
}

export function agentMatches(choice: AgentChoice, state: SessionChatState): boolean {
  if (choice.kind === 'provider') return choice.id === state.provider;
  const preset = choice.preset;
  return state.provider === preset.provider && state.model === preset.model &&
    state.reasoning === preset.reasoning && state.fast === preset.fast;
}

export function currentPreset(choice: SessionChatPreset | undefined, presets: readonly SessionChatPreset[]): boolean {
  return !!choice && presets.some(preset => choice.id === preset.id && sameBackendData(preset, choice));
}

export function agentAction(choice: AgentChoice | null, state: SessionChatState): SessionChatAction | null {
  if (!choice) return null;
  if (choice.kind === 'provider') {
    if (!state.providers.some(item => item.id === choice.id)) throw new Error('Choose an available agent.');
    if (agentMatches(choice, state)) return null;
    if (state.providerLocked) throw new Error('Open the conversation to review the agent already in use.');
    return { type: 'provider', provider: choice.id, expectedProvider: state.provider };
  }
  const preset = choice.preset;
  if (!currentPreset(preset, state.presets)) throw new Error('The saved preset changed. Choose it again.');
  if (agentMatches(choice, state)) return null;
  if (state.providerLocked && preset.provider !== state.provider) throw new Error('Choose a preset for the current agent.');
  return {
    type: 'preset', id: preset.id, expectedProvider: state.provider,
    expectedMix: { model: state.model, reasoning: state.reasoning, fast: state.fast, revision: state.presetDefault.revision },
  };
}
