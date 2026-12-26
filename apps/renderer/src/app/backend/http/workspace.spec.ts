import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { HttpClient } from './client';
import { createWorkspaceApi } from './workspace';

const scope = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherScope = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const task = {
  id: 1, repoId: 2, projectId: 3, name: 'Task', branchName: 'task',
  state: 'ready', stage: 'active', archivedAt: null, updatedAt: '2026-10-26',
};
const session = {
  id: 2, taskId: 1, repoId: 2, name: 'Child', status: 'done', provider: 'codex', updatedAt: '',
};
const target = { taskId: 1, sessionId: 2 };
const invalid = { ok: false, error: { code: 'invalid-response' } };
const uncertain = { ok: false, error: { code: 'outcome-unknown' } };
const stale = { ok: false, error: { code: 'stale-scope' } };

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new HttpClient({ baseUrl: () => 'https://example.test', fetch });
  client.select({ id: scope, environment: { kind: 'local' } });
  onTestFinished(() => client.dispose());
  const api = createWorkspaceApi(client);
  const reply = (value: unknown, status = 200) => fetch.mockResolvedValueOnce(Response.json(value, { status }));
  const latest = () => {
    const [url, init] = fetch.mock.calls.at(-1)!;
    return {
      path: String(url).replace(/^https:\/\/example\.test\/api\/desktop-workspace\//, '/'),
      method: init?.method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined,
    };
  };
  return { api, client, fetch, reply, latest };
}

describe('workspace HTTP requests', () => {
  it('coalesces waits only at the same cursor and ties cancellation to the request and scope', async () => {
    const { api, client, fetch } = setup();
    const input = { after: 3, requestId: scope };
    for (const bad of [{ ...input, after: -1 }, { ...input, requestId: 'x' }, { ...input, url: 'https://example.com' }])
      expect(() => api.workspaceWait(scope, bad)).toThrow();
    let finish!: (response: Response) => void;
    fetch.mockImplementation((_url, options) => new Promise((resolve, reject) => {
      finish = resolve;
      options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const first = api.workspaceWait(scope, input);
    const duplicate = api.workspaceWait(scope, input);
    await api.workspaceCancelWait(otherScope, scope);
    await api.workspaceCancelWait(scope, otherScope);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]![0])).toBe('https://example.test/api/desktop-workspace/revision?after=3');
    const revision = {
      revision: 4, version: 1, revisionWait: true, sessionPriority: true, sessionNesting: true,
      sessionNestingOrder: true, sessionArchive: true, sessionArchiveHistory: true, sessionArchiveChildren: true,
    };
    finish(Response.json({ ...revision, private: 'discard' }));
    expect(await first).toEqual({ ok: true, value: revision });
    expect(await duplicate).toEqual(await first);
    const waits = [4, 5].map(after => api.workspaceWait(scope, { ...input, after }));
    await api.workspaceCancelWait(scope, input.requestId);
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const wait of waits) expect((await wait).ok).toBe(false);
    const pending = api.workspaceWait(scope, input);
    client.select({ id: otherScope, environment: { kind: 'local' } });
    expect(await pending).toMatchObject(stale);
    expect(await api.workspaceWait(scope, input)).toMatchObject(stale);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('rejects invalid bounds, setup, consent and Git inputs before fetch', () => {
    const { api, fetch } = setup();
    const project = { name: 'x', path: '/x' };
    const selection = { includeUnstaged: true, excluded: [], includedSecrets: [] };
    // Exercise runtime validation with values outside the TypeScript contracts.
    const malformed = (method: keyof typeof api, ...args: unknown[]) => {
      expect(() => Reflect.apply(api[method]!, api, [scope, ...args])).toThrow();
    };
    malformed('workspaceProjects', { limit: 101 });
    malformed('workspaceTasks', { projectId: -1 });
    malformed('workspaceCreateProject', { ...project, additionalPaths: Array(20).fill('/x') });
    for (const repositorySetup of [[], [{ path: '/other', initialize: true }], [{ path: '/x', initialize: 'yes' }],
      [{ path: '/x', initialize: true, clone: 'https://example.com/x.git' }]])
      malformed('workspaceCreateProject', { ...project, repositorySetup });
    for (const image of ['https://example.com/icon.png', 'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFAAAABQ' + 'A'.repeat(40_000)])
      malformed('workspaceUpdateProject', { projectId: 1, appearance: { image } });
    for (const input of [{ projectId: null, state: 'active', query: 'a' }, { projectId: -1, state: 'active', query: 'pay' },
      { projectId: null, state: 'unknown', query: 'pay' }]) malformed('workspaceSearchTasks', input);
    for (const excluded of [['../outside'], Array(1001).fill('file')])
      malformed('workspaceCommitPreview', { taskId: 1, ...selection, excluded });
    malformed('workspaceGitAction', { taskId: 1, type: 'commit', message: '', selection, revision: 'invalid' });
    malformed('workspaceGitAction', { taskId: 1, type: 'arbitrary-command' });
    malformed('workspaceBranches', { repoId: 1, includeRemote: 'true' });
    malformed('workspaceBranches', { repoId: 1, includeRemote: true, query: 'x'.repeat(254) });
    malformed('workspaceFinishTask', { taskId: 1, confirmStop: 'yes' });
    malformed('workspaceKeepTaskOpen', { taskId: 1 });
    malformed('workspaceTaskRequest', { repoId: 0, requestId: 'stable' });
    malformed('workspaceTaskRequest', { repoId: 2, requestId: 'x'.repeat(101) });
    for (const recovery of ['arbitrary', { confirmExternal: true }, null]) malformed('workspaceRetryTask', 1, recovery);
    malformed('workspaceRetryTask', 1, 'snapshot', 'a'.repeat(40));
    malformed('workspaceRetryTask', 1, 'use-saved-ref', 'not-an-id');
    for (const input of [null, { taskId: 1, order: 'other' }, { taskId: 1, state: 'all' },
      { taskId: 1, state: 'priority', parentSessionId: null }, { taskId: 1, childOrder: 'nested' },
      { taskId: 1, parentSessionId: null, childOrder: 'nested' }, { taskId: 1, parentSessionId: 4, childOrder: 'other' },
      { taskId: 1, parentSessionId: 4, childOrder: 'nested', cursor: '1:2:3' }]) malformed('workspaceSessions', input);
    for (const parentSessionId of [undefined, '4', -1, 0, 1.2, 2]) malformed('workspaceMoveSession', { ...target, parentSessionId });
    for (const input of [null, { ...target, sessionId: 0 }, { ...target, taskId: '1' }]) malformed('workspaceDeleteSession', input);
    for (const input of [target, { ...target, sessionId: -1, confirmStop: true }, { ...target, confirmStop: 'yes' },
      { ...target, confirmStop: true, includeChildren: 'yes' }]) malformed('workspaceArchiveSession', input);
    for (const stopAgents of [[], [2], [3, 3], [0], ['3'], Array.from({ length: 33 }, (_, i) => i + 3)])
      malformed('workspaceArchiveSession', { ...target, confirmStop: true, stopAgents });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves exact remote branch identities and accepts legacy branch rows', async () => {
    const { api, reply, latest } = setup();
    const legacy = { name: 'main', current: true, isDefault: true, defaultBase: 'main', heldTaskName: null };
    const remote = { ...legacy, name: 'upstream/review', ref: 'refs/remotes/upstream/review', remoteBranch: 'review', current: false, isDefault: false };
    const read = () => api.workspaceBranches(scope, { repoId: 1, query: 'topic review', limit: 2, includeRemote: true });
    reply([remote, legacy]);
    expect(await read()).toEqual({ ok: true, value: [remote, legacy] });
    expect(latest()).toMatchObject({ method: 'GET', path: '/branches?repoId=1&query=topic+review&limit=2&includeRemote=true' });
    for (const rows of [[{ ...remote, ref: 'refs/heads/other' }], [{ ...remote, remoteBranch: 'other' }], [legacy, legacy, legacy]]) {
      reply(rows);
      expect(await read()).toMatchObject(invalid);
    }
  });

  it('checks project names and requests activity while accepting engines without counts', async () => {
    const { api, latest, reply } = setup();
    for (const name of ['', ' ', 'x'.repeat(101)]) expect(() => api.workspaceProjectNameAvailability(scope, name)).toThrow();
    reply({ available: false });
    expect(await api.workspaceProjectNameAvailability(scope, '  Taken & archived  ')).toEqual({ ok: true, value: { available: false } });
    expect(latest().path).toBe('/projects/name-availability?name=Taken+%26+archived');
    reply({ available: 'yes' });
    expect(await api.workspaceProjectNameAvailability(scope, 'Check')).toMatchObject(invalid);
    const read = () => api.workspaceProjects(scope, { limit: 1 });
    const project = { id: 1, name: 'One', agentInstructions: null };
    const legacy = { items: [project], nextCursor: '1' };
    const activity = { running: 2, attention: 0 };
    const page = { items: [{ ...project, activity }], nextCursor: '1', totalActivity: { running: 3, attention: 1 } };
    for (const data of [legacy, page]) {
      reply(data);
      expect(await read()).toEqual({ ok: true, value: data });
      expect(latest().path).toBe('/projects?limit=1&images=true&activity=true');
    }
    for (const counts of [null, {}, { running: -1, attention: 0 }, { running: 1, attention: 1.5 },
      { running: Number.MAX_SAFE_INTEGER + 1, attention: 0 }, { running: 0, attention: '0' }]) {
      reply({ ...page, totalActivity: counts });
      expect(await read()).toMatchObject(invalid);
      reply({ ...page, items: [{ ...project, activity: counts }] });
      expect(await read()).toMatchObject(invalid);
    }
    reply({ ...legacy, totalActivity: page.totalActivity });
    expect(await read()).toMatchObject(invalid);
    reply({ items: [project, project], nextCursor: null });
    expect(await read()).toMatchObject(invalid);
  });

  it('pins project edits to the selected project and sends repository setup only on creation', async () => {
    const { api, reply, latest } = setup();
    const project = { id: 3, name: 'One', agentInstructions: null };
    const detail = { project, repositories: { items: [], nextCursor: null } };
    const creation = { name: 'One', path: '/repo', repositorySetup: [{ path: '/repo', initialize: true }] };
    reply(detail);
    expect(await api.workspaceCreateProject(scope, creation)).toEqual({ ok: true, value: detail });
    expect(latest()).toEqual({ path: '/projects', method: 'POST', body: { ...creation, additionalPaths: [] } });
    reply(detail);
    expect((await api.workspaceProject(scope, 3)).ok).toBe(true);
    reply(detail);
    expect((await api.workspaceAddRepository(scope, { projectId: 3, path: '/other' })).ok).toBe(true);
    expect(latest()).toEqual({ method: 'POST', path: '/projects/3/repositories', body: { path: '/other' } });
    reply({ ...detail, project: { ...project, id: 4 } });
    expect(await api.workspaceUpdateProject(scope, { projectId: 3, name: 'New' })).toMatchObject(uncertain);
    expect(latest()).toEqual({ method: 'PATCH', path: '/projects/3', body: { name: 'New' } });
    reply({ accepted: true });
    expect((await api.workspaceArchiveProject(scope, 3)).ok).toBe(true);
    expect(latest().path).toBe('/projects/3/archive');
    reply({ accepted: true });
    expect((await api.workspaceRestoreProject(scope, 3)).ok).toBe(true);
    expect(latest().path).toBe('/projects/3/restore');
    reply([]);
    expect(await api.workspaceFolders(scope, { query: '/test & demo' })).toEqual({ ok: true, value: [] });
    expect(latest().path).toBe('/folders?query=%2Ftest+%26+demo&limit=20');
  });

  it('checks resource ownership for task setup, lifecycle and metadata requests', async () => {
    const { api, reply, latest } = setup();
    const input = { name: 'Task', repoId: 2, requestId: 'stable' };
    reply({ ...task, repoId: 3 });
    expect(await api.workspaceCreateTask(scope, input)).toMatchObject(uncertain);
    expect(latest()).toEqual({ method: 'POST', path: '/tasks', body: { ...input, mode: 'new' } });
    reply({ ...session, taskId: 2 });
    expect(await api.workspaceCreateSession(scope, { taskId: 1 })).toMatchObject(uncertain);
    reply({ ...task, id: 2 });
    expect(await api.workspaceTask(scope, 1)).toMatchObject(invalid);
    reply({ ...task, name: 'New' });
    expect((await api.workspaceRenameTask(scope, { taskId: 1, name: 'New' })).ok).toBe(true);
    expect(latest()).toEqual({ method: 'PATCH', path: '/tasks/1', body: { name: 'New' } });
    reply(task);
    expect((await api.workspaceSetStage(scope, { taskId: 1, stage: 'active' })).ok).toBe(true);
    expect(latest()).toEqual({ method: 'PATCH', path: '/tasks/1/stage', body: { stage: 'active' } });
    reply({ ...task, temporary: true });
    expect(await api.workspaceKeepTaskOpen(scope, 1)).toMatchObject(uncertain);
    reply({ taskId: 1, running: 0, sessions: 1, terminals: 0, unpushed: 0, actions: 0 });
    expect((await api.workspaceClosePreview(scope, 1)).ok).toBe(true);
    reply(task);
    expect((await api.workspaceReopenTask(scope, 1)).ok).toBe(true);
    reply([task]);
    expect(await api.workspaceSearchTasks(scope, { projectId: 4, query: 'Task', state: 'active' })).toMatchObject(invalid);
    reply({ version: 1, revision: 1, sessionPriority: 'yes' });
    expect(await api.workspaceRevision(scope)).toMatchObject(invalid);
  });

  it('maps known project errors to local copy and never replays a rejected deletion', async () => {
    const { api, fetch, reply, latest } = setup();
    reply({ message: 'private' }, 400);
    expect(await api.workspaceCreateProject(scope, { name: 'Project', path: '/repo' }))
      .toMatchObject({ error: { message: expect.stringMatching(/repository folders/) } });
    const blocked = JSON.stringify({ code: 'active_tasks', message: 'private backend text', diagnostic: 'secret' });
    const generic = 'The operation conflicts with the current workspace state.';
    const cases = [
      { body: blocked, expected: 'A task opened while this project was being deleted. Try deleting the project again.' },
      { body: JSON.stringify({ code: 'project_cleanup_failed' }), expected: 'Could not stop all project processes. The project was kept. Try deleting it again.' },
      { body: JSON.stringify({ code: 'unknown', message: 'private' }), expected: generic },
      { body: JSON.stringify({ code: 'toString' }), expected: generic },
      { body: '{', expected: generic }, { body: 'null', expected: generic },
      { body: blocked, type: 'text/html', expected: generic },
      { body: ' '.repeat(4096) + blocked, expected: generic },
      { body: blocked, declared: '5000', expected: generic },
      { body: blocked, status: 404, expected: 'The selected resource no longer exists.' },
    ];
    for (const { body, type, status = 409, expected, declared } of cases) {
      const headers = new Headers({ 'Content-Type': type ?? 'application/json' });
      if (declared) headers.set('Content-Length', declared);
      fetch.mockResolvedValueOnce(new Response(body, { status, headers }));
      expect(await api.workspaceDeleteProject(scope, 1)).toEqual({ ok: false, error: { code: 'http', status, message: expected } });
      expect(latest()).toMatchObject({ method: 'POST', path: '/projects/1/delete' });
    }
    reply({ accepted: true }, 201);
    expect((await api.workspaceDeleteProject(scope, 1)).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(cases.length + 2);
  });

  it('decodes bounded task pages and validates additional setup capabilities without leaking private fields', async () => {
    const { api, reply } = setup();
    const read = () => api.workspaceTasks(scope, { projectId: task.projectId });
    const page = (item: object) => ({ items: [item], nextCursor: '1' });
    const setupIssue = { code: 'external-checkout', message: 'Checked out.', workspacePath: '/work', canUseSnapshot: true };
    for (const extra of [
      {}, { projectRepositoryCount: 1 }, { projectRepositoryCount: 2 },
      ...['queued', 'fetching', 'waiting', 'checkout', 'sessions'].map(setupStep => ({ state: 'preparing', setupStep })),
      ...['prepare', 'restore-branch', 'new-workspace'].map(workspaceRecovery => ({ setupIssue: { ...setupIssue, workspaceRecovery } })),
      { setupIssue: { ...setupIssue, canExceedWorktreeLimit: true, canUseSavedRef: true, closeFailed: true } },
    ]) {
      reply(page({ ...task, ...extra, token: 'secret' }));
      expect(await read()).toEqual({ ok: true, value: page({ ...task, ...extra }) });
    }
    reply(page({ ...task, setupIssue: { ...setupIssue, secret: 'private' } }));
    expect(await read()).toEqual({ ok: true, value: page({ ...task, setupIssue }) });
    const badIssues = [
      { code: 'arbitrary' }, { canUseSnapshot: 'yes' }, { message: 'x'.repeat(501) }, { workspacePath: 'bad\npath' },
      { closeFailed: 'yes' }, ...[null, 'arbitrary', 1].flatMap(value =>
        [{ workspaceRecovery: value }, { canExceedWorktreeLimit: value }, { canUseSavedRef: value }]),
    ];
    for (const extra of [
      { state: 'unknown' }, { stage: 'done' }, { id: -1 }, { name: 'x'.repeat(161) }, { projectId: 7 },
      ...[0, -1, 1.5, '2', null].map(projectRepositoryCount => ({ projectRepositoryCount })),
      ...['refreshing_ref', '', null, 3].map(setupStep => ({ setupStep })),
      ...badIssues.map(fields => ({ setupIssue: { ...setupIssue, ...fields } })),
    ]) {
      reply(page({ ...task, ...extra }));
      expect(await read()).toMatchObject(invalid);
    }
    for (const value of [{ items: Array(101).fill(task), nextCursor: null }, { items: [], nextCursor: '-1' }]) {
      reply(value);
      expect(await read()).toMatchObject(invalid);
    }
  });

  it('reconciles by repository and request ID and sends only the selected recovery intent', async () => {
    const { api, latest, reply, fetch } = setup();
    const read = () => api.workspaceTaskRequest(scope, { repoId: 2, requestId: 'stable' });
    reply({ task: null });
    expect(await read()).toEqual({ ok: true, value: { task: null } });
    expect(latest()).toMatchObject({ method: 'GET', path: '/task-requests?repoId=2&requestId=stable' });
    reply({ task: { ...task, private: 'discard' } });
    expect(await read()).toEqual({ ok: true, value: { task } });
    reply({ task: { ...task, repoId: 9 } });
    expect(await read()).toMatchObject(invalid);
    for (const recovery of [undefined, 'use-existing', 'snapshot', 'exceed-worktree-limit', 'use-saved-ref'] as const) {
      reply(task);
      expect((await api.workspaceRetryTask(scope, 1, recovery)).ok).toBe(true);
      expect(latest()).toEqual({ method: 'POST', path: '/tasks/1/retry', body: recovery && { recovery } });
    }
    const savedCommit = 'a'.repeat(40);
    reply(task);
    await api.workspaceRetryTask(scope, 1, 'use-saved-ref', savedCommit);
    expect(latest().body).toEqual({ recovery: 'use-saved-ref', savedCommit });
    reply({ ...task, id: 2 });
    expect(await api.workspaceRetryTask(scope, 1, 'snapshot')).toMatchObject(uncertain);
    reply({ ...task, id: 2, state: 'finished' });
    expect(await api.workspaceFinishTask(scope, { taskId: 1, confirmStop: true })).toMatchObject(uncertain);
    expect(await api.workspaceRetryTask(otherScope, 1, 'use-existing')).toMatchObject(stale);
    expect(fetch).toHaveBeenCalledTimes(11);
  });

  it('validates commit previews, preserves explicit selection and limits Git diagnostics to known codes', async () => {
    const { api, latest, reply } = setup();
    const file = { path: ' spaced file.txt ', status: 'M', add: 3, del: 1, staged: true };
    const preview = {
      taskId: 1, revision: 'a'.repeat(64), items: [file], nextCursor: null, matches: 1, total: 1, unstaged: 0,
      selected: { files: 1, add: 3, del: 1, staged: 1, unstaged: 0 }, running: [],
    };
    const summary = { taskId: 1, branch: 'work', upstream: null, ahead: 1, behind: 0, files: 0, additions: 0, deletions: 0, conflicted: false };
    const selection = { includeUnstaged: true, excluded: [file.path], includedSecrets: [] };
    const read = () => api.workspaceCommitPreview(scope, { taskId: 1, ...selection });
    reply({ ...preview, private: 'discard' });
    expect(await read()).toEqual({ ok: true, value: preview });
    expect(latest()).toEqual({ method: 'POST', path: '/tasks/1/commit-preview', body: { ...selection, query: '' } });
    for (const extra of [{ taskId: 2 }, { items: Array(101).fill(file) }, { revision: 'bad' },
      { selected: { ...preview.selected, files: -1 } }, { items: [{ ...file, flag: 'unknown' }] }]) {
      reply({ ...preview, ...extra });
      expect(await read()).toMatchObject(invalid);
    }
    const commit = { type: 'commit', message: '', selection, revision: preview.revision, push: true } as const;
    reply(summary);
    expect((await api.workspaceGitAction(scope, { taskId: 1, ...commit })).ok).toBe(true);
    expect(latest().body).toEqual(commit);
    const changesRevision = 'b'.repeat(64);
    reply({ ...summary, changesRevision });
    expect(await api.workspaceGit(scope, 1)).toEqual({ ok: true, value: { ...summary, changesRevision } });
    for (const invalidRevision of ['', 'x'.repeat(64), 123, 'a'.repeat(65)]) {
      reply({ ...summary, changesRevision: invalidRevision });
      expect(await api.workspaceGit(scope, 1)).toMatchObject(invalid);
    }
    for (const [type, code, expected] of [
      ['commit', 'commit-message-failed', 'Enter a message above'],
      ['commit', 'commit-changes-moved', 'Refresh files'],
      ['commit', 'commit-saved-push-failed', 'commit was saved'],
      ['commit', 'commit-index-locked', 'Another Git operation'],
      ['commit', 'commit-no-changes', 'selected files have no changes Git can commit'],
      ['commit', 'commit-rejected', 'commit hooks'],
      ['commit', 'unknown', 'conflicts with the current workspace'],
      ['push', 'git-push-authentication', 'SSH key'],
      ['push', 'git-push-behind', 'newer commits'],
      ['push', 'git-push-failed', 'pre-push hooks'],
      ['push', 'unknown', 'conflicts with the current workspace'],
      ['sync', 'git-pull-upstream', 'no available upstream'],
      ['sync', 'git-pull-fetch', 'Could not fetch the upstream branch'],
      ['sync', 'git-pull-fast-forward', 'Could not fast-forward the task branch'],
    ] as const) {
      reply({ code, message: 'private Git output' }, 409);
      const body = type === 'commit' ? { type, message: '' } : { type };
      const result = await api.workspaceGitAction(scope, { taskId: 1, ...body });
      expect(result).toMatchObject({ error: { code: 'http', message: expect.stringContaining(expected) } });
      expect(JSON.stringify(result)).not.toContain('private');
      expect(latest().body).toEqual(body);
    }
  });

  it('confines session archive, restoration, deletion and parent moves to their task and scope', async () => {
    const { api, latest, reply, fetch, client } = setup();
    const consent = { confirmStop: true, stopAgents: [3, 4], includeChildren: true };
    reply({ accepted: true });
    expect((await api.workspaceArchiveSession(scope, { ...target, ...consent })).ok).toBe(true);
    expect(latest()).toEqual({ method: 'POST', path: '/tasks/1/sessions/2/archive', body: consent });
    reply({ ...session, canDelete: false, private: 'discard' });
    expect(await api.workspaceRestoreSession(scope, target)).toEqual({ ok: true, value: { ...session, canDelete: false } });
    reply({ ...session, taskId: 9 });
    expect(await api.workspaceRestoreSession(scope, target)).toMatchObject(uncertain);
    reply({ ...session, parentSessionId: 4 });
    const move = () => api.workspaceMoveSession(scope, { ...target, parentSessionId: 4 });
    expect(await move()).toMatchObject({ ok: true, value: { parentSessionId: 4 } });
    expect(latest()).toEqual({ method: 'POST', path: '/tasks/1/sessions/2/parent', body: { parentSessionId: 4 } });
    reply({ ...session, parentSessionId: 5 });
    expect(await move()).toMatchObject(uncertain);
    reply({ accepted: true });
    expect((await api.workspaceDeleteSession(scope, target)).ok).toBe(true);
    expect(latest()).toEqual({ method: 'POST', path: '/tasks/1/sessions/2/delete', body: undefined });
    reply({ accepted: false });
    expect(await api.workspaceDeleteSession(scope, target)).toMatchObject(uncertain);
    client.select({ id: otherScope, environment: { kind: 'local' } });
    expect(await api.workspaceDeleteSession(scope, target)).toMatchObject(stale);
    expect(await api.workspaceArchiveSession(scope, { ...target, ...consent })).toMatchObject(stale);
    expect(await move()).toMatchObject(stale);
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  it('checks nested and archived sessions and priority parent ownership against the query', async () => {
    const { api, reply, latest } = setup();
    const child = { ...session, id: 5, parentSessionId: 2, childCount: 0, status: 'running', turnStatus: 'review', commandCount: 2, childStopRequired: true };
    const page = { items: [child], nextCursor: '2:12' };
    reply(page);
    expect(await api.workspaceSessions(scope, { taskId: 1, parentSessionId: 2, childOrder: 'nested', cursor: '3:20' }))
      .toEqual({ ok: true, value: page });
    expect(latest().path).toContain('cursor=3%3A20&childOrder=nested&parentSessionId=2');
    reply(page);
    expect(await api.workspaceSessions(scope, { taskId: 1, parentSessionId: 2 })).toMatchObject(invalid);
    reply({ ...page, nextCursor: null });
    expect(await api.workspaceSessions(scope, { taskId: 1, parentSessionId: 4 })).toMatchObject(invalid);
    for (const extra of [{ childCount: -1 }, { commandCount: -1 }, { commandCount: 1.5 }, { commandCount: '2' },
      { turnStatus: 7 }, { canDelete: 'yes' }, { status: 'archived' }]) {
      reply({ items: [{ ...child, ...extra }], nextCursor: null });
      expect(await api.workspaceSessions(scope, { taskId: 1, state: 'normal' })).toMatchObject(invalid);
    }
    reply({ items: [{ ...session, status: 'archived' }], nextCursor: '2' });
    expect((await api.workspaceSessions(scope, { taskId: 1, state: 'archived', order: 'latest' })).ok).toBe(true);
    expect(latest().path).toContain('order=latest&state=archived');
    const priority = { ...page, parentSessions: [session], nextCursor: '5' };
    const read = (cursor?: string) => api.workspaceSessions(scope, { taskId: 1, state: 'priority', limit: 1, cursor });
    reply(priority);
    expect(await read()).toEqual({ ok: true, value: priority });
    reply(priority);
    expect(await read('5')).toMatchObject(invalid);
    for (const extra of [{ taskId: 9 }, { id: 7 }, { status: 'archived' }]) {
      reply({ ...priority, parentSessions: [{ ...session, ...extra }] });
      expect(await read()).toMatchObject(invalid);
    }
  });
});
