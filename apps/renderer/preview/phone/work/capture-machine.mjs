/** Called in the renderer by capture.component. Add only the missing gallery
 * operations to the disposable phone document. Task creation, chat, the live
 * workspace and navigation continue through the integrated preview. */
export async function supplyWork({ hub }) {
  if (hub.connection.machine()?.machineId !== 'phone-preview') throw new Error('Use the isolated phone preview.');
  const api = hub.api, original = { ...api };
  const yes = value => ({ ok: true, value });
  const no = message => ({ ok: false, error: { code: 'http', status: 409, message } });
  const scope = hub.scope();
  const projects = new Map(), edits = new Map();
  let first = true, refused = false;
  const atlas = { name: 'Atlas', path: '/Users/ada/code/Atlas', dir: true, git: 'main' };
  const folder = { name: 'Playground', path: '/Users/ada/code/Playground', dir: true, git: null };
  api.workspaceProjects = async (...args) => {
    const reply = await original.workspaceProjects(...args);
    if (!reply.ok) return reply;
    return yes({ ...reply.value, items: first ? [] : reply.value.items.map(row => projects.get(row.id)?.project ?? row) });
  };
  api.workspaceProject = async (lease, id) => projects.has(id) ? yes(projects.get(id)) : original.workspaceProject(lease, id);
  api.workspaceFolders = async (_, { query }) => {
    if (query === '~/') return yes([{ name: 'code', path: '/Users/ada/code', git: null, dir: true }]);
    if (query === '~/code/' || query === '/Users/ada/code/') return yes([atlas, folder]);
    return yes([]);
  };
  api.workspaceProjectNameAvailability = async (_, name) => yes({ available: name !== 'Orbit' });
  api.workspaceCreateProject = async (_, body) => {
    if (body.name !== atlas.name || body.path !== atlas.path) return no('Choose Atlas in the preview.');
    const project = { id: 1, name: body.name, appearance: body.appearance, agentInstructions: null };
    const repositories = { nextCursor: null, items: [{ id: 1, name: atlas.name, projectId: 1, path: atlas.path, defaultBase: 'main' }] };
    first = false;
    projects.set(1, { project, repositories });
    await hub.store.refresh();
    return yes(projects.get(1));
  };
  api.workspaceUpdateProject = async (lease, { projectId, ...patch }) => {
    const reply = await api.workspaceProject(lease, projectId);
    if (!reply.ok) return reply;
    projects.set(projectId, { ...reply.value, project: { ...reply.value.project, ...patch } });
    return yes(projects.get(projectId));
  };
  api.workspaceBranches = async (_, { query }) => {
    if (!refused && query === 'retry') { refused = true; return no('The branch list changed. Search again.'); }
    const items = ['main', 'retry', 'fix/retry', 'origin/fix/retry', 'fix/retry-limits'].map((name, i) => ({
      name, current: i === 0, isDefault: i === 0, defaultBase: 'main', heldTaskName: i === 1 ? 'Check payments' : null,
      ref: (i === 3 ? 'refs/remotes/' : 'refs/heads/') + name, ...(i === 3 ? { remoteBranch: 'fix/retry' } : {}),
    }));
    return yes(items.filter(item => item.name.includes(query)));
  };
  api.sessionChatRead = async (...args) => {
    const reply = await original.sessionChatRead(...args);
    if (!reply.ok) return reply;
    const state = { ...reply.value.state, presets: [
      { id: 'testing', name: 'Careful review', provider: 'codex', providerLabel: 'Codex', model: 'gpt-6',
        modelLabel: 'GPT-6', reasoning: 'high', fast: false },
    ] };
    return yes({ ...reply.value, state });
  };
  const alter = row => {
    if (row.id === 18) return { ...row, state: 'failed', setupStep: 'checkout', setupIssue: {
      code: 'external-checkout', canUseSnapshot: true, workspacePath: '/Users/ada/code/Atlas',
      message: 'This branch is already checked out. Choose where to work.',
    } };
    if (row.id !== 15) return row;
    const task = { ...row, ...edits.get(row.id) };
    if (task.sessions) {
      const session = row.sessions.items[0];
      task.sessions = { ...row.sessions, nextCursor: 'earlier', items: [{ ...session, childCount: 1, activeChildAgents: [708] }] };
    }
    return task;
  };
  api.workspaceTasks = async (...args) => {
    const reply = await original.workspaceTasks(...args);
    if (!reply.ok) return reply;
    return yes({ ...reply.value, items: first ? [] : reply.value.items.map(alter) });
  };
  api.workspaceTask = async (...args) => {
    const reply = await original.workspaceTask(...args);
    return reply.ok ? yes(alter(reply.value)) : reply;
  };
  api.workspaceSessions = async (lease, input) => {
    if (input.taskId !== 15) return original.workspaceSessions(lease, input);
    const child = input.view === 'children';
    return yes({ nextCursor: null, items: [{
      id: child ? 708 : 39, taskId: 15, provider: 'codex', status: child ? 'running' : 'done',
      name: child ? 'Compare results' : 'Measure export time', updatedAt: new Date().toISOString(),
      ...(child ? { parentSessionId: input.parentSessionId, order: 0 } : {}),
    }] });
  };
  const update = (lease, { taskId, ...patch }) => {
    edits.set(taskId, { ...edits.get(taskId), ...patch });
    return api.workspaceTask(lease, taskId);
  };
  api.workspaceRenameTask = update;
  api.workspaceSetStage = update;
  api.workspaceClosePreview = async (_, taskId) => yes({
    taskId, sessions: 3, running: 2, terminals: 1, apps: 1, actions: 0, unpushed: 2, uncommitted: 3,
  });
  api.workspaceCommitPreview = async (_, { taskId }) => yes({
    taskId, total: 3, unstaged: 2, revision: 'd'.repeat(64), items: [], running: [],
    matches: 3, nextCursor: null, selected: { files: 1, add: 2, del: 1, staged: 1, unstaged: 0 },
  });
  if (!scope) throw new Error('The preview needs an active lease.');
  await hub.store.refresh();
}

/** Lose exactly one POST response. The underlying gallery still creates the
 * real task and conversation, and can report them by the original request. */
export function interruptNextTask({ hub }) {
  if (hub.connection.machine()?.machineId !== 'phone-preview') throw new Error('Use the isolated phone preview.');
  const api = hub.api, create = api.workspaceCreateTask, git = api.workspaceGit;
  let saved;
  api.workspaceCreateTask = async (lease, input) => {
    const reply = await create(lease, input);
    if (!reply.ok) return reply;
    if (saved) throw new Error('A second task was requested.');
    saved = { id: input.requestId, task: reply.value };
    return { ok: false, error: { code: 'outcome-unknown', message: 'The connection stopped before the reply arrived.' } };
  };
  api.workspaceTaskRequest = async (lease, input) => {
    if (!saved || input.requestId !== saved.id || input.repoId !== saved.task.repoId || lease !== hub.scope()) {
      throw new Error('Expected the same task receipt.');
    }
    return { ok: true, value: { task: saved.task } };
  };
  api.workspaceGit = async (lease, id) => {
    const reply = await git(lease, id);
    return reply.ok && id === saved?.task.id ? { ok: true, value: {
      ...reply.value, files: 0, additions: 0, deletions: 0, ahead: 0,
    } } : reply;
  };
}
