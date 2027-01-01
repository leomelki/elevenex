import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { HttpClient } from './client';
import { createWorkspaceApi } from './workspace';

const scope = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherScope = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const task = {
  id: 1, repoId: 2, projectId: 3, name: 'Task', branchName: 'task',
  state: 'ready', stage: 'active', archivedAt: null, updatedAt: '2026-10-26',
  projectName: 'Project', repoName: 'repository', projectRepositoryCount: 1, position: 0,
};
const session = {
  id: 2, taskId: 1, name: 'Child', status: 'done', provider: 'codex', updatedAt: '',
};
const changes = `${scope}:12`;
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
  it('distinguishes numeric-only Desk engines from those accepting blank limits', async () => {
    const { api, reply } = setup();
    const page = { items: [], more: false, running: [] };
    reply(page);
    expect(await api.workspaceLeads(scope)).toMatchObject({ ok: true, value: { optionalLeadLimits: false } });
    reply({ ...page, started: {} });
    expect(await api.workspaceLeads(scope)).toMatchObject({ ok: true, value: { optionalLeadLimits: true } });
    reply({ ...page, started: {}, optionalLeadLimits: false });
    expect(await api.workspaceLeads(scope)).toMatchObject({ ok: true, value: { optionalLeadLimits: false } });
    reply({ ...page, optionalLeadLimits: 'true' });
    expect(await api.workspaceLeads(scope)).toMatchObject(invalid);
  });

  it('uses the exact visible IDs and validates Desk reply and progress shapes', async () => {
    const { api, reply, latest } = setup();
    const talk = { id: scope, text: 'Again?', state: 'answered', at: 1, reply: 'Done', tasks: [42], cut: false };
    const goal = { task: 3, session: 8, project: 2, title: 'Review', next: 'Test', revision: 12, paused: false, children: [],
      done: 0, question: null, checks: ['passed', 'untested'], talks: [talk] };
    reply({ items: [goal], more: false, started: { 8: 12345 } });
    expect(await api.workspaceLeads(scope, undefined, 3, { project: 2, keep: [3, 5] })).toMatchObject({
      ok: true, value: { items: [goal], started: { 8: 12345 } },
    });
    expect(latest().path).toBe('/leads?task=3&project=2&keep=3%2C5');
    reply({ items: [{ ...goal, stopped: true, closed: 12345 }], more: false });
    expect(await api.workspaceLeads(scope)).toMatchObject({ ok: true, value: { items: [{ stopped: true, closing: true }] } });
    for (const extra of [{ checks: ['unknown'] }, { stopped: 'true' }, { closed: -1 }, { talks: [talk, talk] }, { talks: [{...talk, tasks:[-1]}] }]) {
      reply({ items: [{ ...goal, ...extra }], more: false });
      expect(await api.workspaceLeads(scope)).toMatchObject(invalid);
    }
    expect(() => api.workspaceLeads(scope, undefined, undefined, {keep: Array(65).fill(1)})).toThrow();
  });

  it('accepts verified image versions and legacy observations, refusing URLs and mixed candidates', async () => {
    const { api, reply } = setup();
    const verifier = { task: 2, session: 5, name: 'Test', group: 'Tests', branch: '', role: 'verifier', agent: 'codex',
      brief: 'Check the file', note: '', scope: ['.'], after: [], tip: null, changed: 1, state: 'checked' };
    const picture = { id: 'preview', label: 'Dark', version: 3 };
    const check = { criterion: 'Readable', observation: 'Saw all lines', verdict: 'passed' };
    const proof = { task: 2, session: 5, candidate: 'abc', result: null, stale: false, accepted: false,
      checker: 'codex', gaps: '', risk: '', undo: '', checks: [check] };
    const goal = { task: 1, session: 3, project: 4, title: 'Read', next: '', revision: 3, paused: false, summary: 'OK',
      candidate: 'abc', branch: 'test', brief: '', criteria: ['Readable'], changes: [], used: 1, workers: [verifier],
      question: null, undo: null, limits: { parallel: null, assignments: null, integrate: true, builder: null, investigator: null, verifier: null } };
    const read = (update: object) => {
      reply({ goal: { ...goal, proof: { ...proof, ...update } }, live: [], problem: null });
      return api.workspaceLead(scope, 1);
    };
    const shots = (image: object) => ({ checks: [{ ...check, proof: { kind: 'shots', shots: [image] } }] });
    expect(await read({})).toMatchObject({ ok: true, value: { goal: { proof: { checks: [check] } } } });
    expect(await read(shots(picture))).toMatchObject({ ok: true, value: { goal: { proof: shots(picture) } } });
    expect(await read(shots({ ...picture, id: 'https://other.invalid/image' }))).toMatchObject(invalid);
    expect(await read(shots({ ...picture, version: 0 }))).toMatchObject(invalid);
    expect(await read({ session: 3 })).toMatchObject(invalid);
    expect(await read({ candidate: 'xyz' })).toMatchObject(invalid);
    expect(await read({ candidate: 'xyz', stale: true })).toMatchObject({ ok: true });
  });

  it('checks scoped lead identities, caps and interrupted mutations', async () => {
    const { api, reply, fetch } = setup();
    reply({ items: Array(33).fill({}), more: true });
    expect(await api.workspaceLeads(scope)).toMatchObject(invalid);
    reply({ goal: { task: 3 } });
    expect(await api.workspaceLead(scope, 2)).toMatchObject(invalid);
    const request = { task: 3, revision: 1, requestId: 'desk', command: { action: 'take' as const, child: 5 } };
    reply({ task: 1, session: 8, revision: 2, child: 5, prompt: null, delivery: null });
    expect(await api.workspaceChangeLead(scope, request)).toMatchObject(uncertain);
    expect(await api.workspaceChangeLead(otherScope, request)).toMatchObject(stale);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('reads the repositories and agents of a goal, and ties its proof to the candidate of each', async () => {
    const { api, reply, latest } = setup();
    const builder = { task: 2, session: 5, name: 'Build', group: 'API', branch: 'work', role: 'builder', agent: 'claude', replaces: null,
      brief: '', note: '', scope: ['.'], after: [], tip: null, changed: 1, state: 'checked' };
    const verifier = { ...builder, task: 3, session: 6, role: 'verifier' };
    const proof = { task: 3, session: 6, candidate: 'abc', result: null, stale: false, accepted: false,
      checker: 'codex', gaps: '', risk: '', undo: '', checks: [] };
    const goal = { task: 1, session: 3, project: 4, title: 'Ship', next: '', revision: 3, paused: false, summary: '', candidate: 'abc',
      branch: 'home', brief: '', criteria: [], changes: [], used: 1, workers: [builder, verifier], question: null, undo: null, proof,
      limits: { parallel: null, assignments: null, integrate: true, builder: null, investigator: null, verifier: null } };
    const read = (update: object = {}, detail: object = {}) => {
      reply({ goal: { ...goal, ...update }, live: [], problem: null, ...detail });
      return api.workspaceLead(scope, 1);
    };
    const old = await read();
    if (!old.ok) throw new Error(old.error.message);
    for (const value of [old.value, old.value.goal, old.value.goal.workers[0], old.value.goal.proof])
      for (const name of ['repos', 'remotes', 'repo', 'harness', 'model', 'effort', 'why', 'candidates']) expect(value).not.toHaveProperty(name);

    const home = { repo: 7, name: 'app', path: '/app', task: 1, branch: 'home', candidate: 'abc' };
    const other = { repo: 8, name: 'api', path: '/api', task: 9, branch: 'work', candidate: 'def', published: { candidate: 'def', remote: 'origin' } };
    const repos = [home, other], candidates = [{ repo: 8, candidate: 'def' }];
    const chosen = { ...builder, repo: 8, harness: 'claude', model: 'opus', effort: null, why: 'Knows the API' };
    const remotes = [{ repo: 7, remote: 'origin' }, { repo: 8, remote: null }];
    const full = { repos, workers: [chosen, verifier], proof: { ...proof, candidates } };
    expect(await read(full, { remotes })).toMatchObject({ ok: true, value: { remotes, goal: { ...full, proof: { candidates } } } });
    expect(await read({ repos: [{ ...home, published: null }] })).toMatchObject({ ok: true, value: { goal: { repos: [home] } } });
    expect(await read({ ...full, proof: { ...proof, stale: true, candidates: [{ repo: 8, candidate: 'old' }] } })).toMatchObject({ ok: true });
    for (const update of [
      { proof: { ...proof, candidates } }, { ...full, proof: { ...proof, candidates: [{ repo: 8, candidate: 'old' }] } },
      { ...full, proof: { ...proof, candidates: [{ repo: 10, candidate: 'def' }] } },
      { repos: [other, home] }, { repos: [{ ...home, candidate: 'old' }] }, { repos: [home, home] }, { repos: [{ ...home, path: undefined }] },
      { repos: [home, ...Array.from({ length: 20 }, (_, index) => ({ ...other, repo: index + 8 }))] },
      ...[{ repo: 0 }, { model: 7 }, { effort: true }, { why: ['x'] }].map(extra => ({ workers: [{ ...chosen, ...extra }, verifier] })),
    ]) expect(await read(update)).toMatchObject(invalid);
    expect(await read(full, { remotes: [{ repo: 8 }] })).toMatchObject(invalid);

    const card = { task: 1, session: 3, project: 4, title: 'Ship', next: '', revision: 3, paused: false, children: [], done: 0, question: null };
    reply({ items: [{ ...card, repos: ['app', 'api'] }, card], more: false });
    const page = await api.workspaceLeads(scope);
    expect(page).toMatchObject({ ok: true, value: { items: [{ repoNames: ['app', 'api'] }, {}] } });
    expect(page.ok && page.value.items[1]).not.toHaveProperty('repoNames');
    expect(page.ok && page.value.items[1]).not.toHaveProperty('support');
    const troubles = [{ task: 9, repo: 'api', kind: 'setup' }, { task: 12, repo: 'api', kind: 'left' }];
    reply({ items: [{ ...card, support: [9, 12], troubles }], more: false });
    expect(await api.workspaceLeads(scope)).toMatchObject({ ok: true, value: { items: [{ support: [9, 12], troubles }] } });
    for (const wrong of [{ repos: Array(21).fill('app') }, { support: Array.from({ length: 65 }, (_, index) => index + 1) }, { support: ['9'] },
      { support: [9], troubles: [{ task: 9, repo: 'api', kind: 'other' }] }]) {
      reply({ items: [{ ...card, ...wrong }], more: false });
      expect(await api.workspaceLeads(scope)).toMatchObject(invalid);
    }

    const close = { task: 1, revision: 3, requestId: 'close', command: { action: 'close' as const, candidate: 'abc', remote: 'origin', children: [2],
      remotes: [{ repo: 8, remote: 'origin' }] } };
    reply({ task: 1, session: 3, revision: 4, child: null, prompt: null, delivery: null });
    expect((await api.workspaceChangeLead(scope, close)).ok).toBe(true);
    expect(latest().body).toEqual(close);
  });

  it('reads what a first message can start with', async () => {
    const { api, reply, latest } = setup();
    const found = { path: '/work/app ', name: 'app', repoId: 2, projectId: 3, usedAt: 1_790_000_000_000 };
    const fresh = { path: '/work/new', name: 'new', repoId: null, projectId: null, usedAt: null };
    const preset = { id: 'deep', name: 'Deep', provider: 'claude', providerLabel: 'Claude', model: 'opus', modelLabel: 'Opus', reasoning: 'high', fast: false };
    const catalog = { provider: 'claude', label: 'Claude', models: [{ id: 'opus', label: 'Opus', reasoningEfforts: ['high'], supportsFastMode: false }],
      model: 'opus', reasoning: 'high', fast: false, reasoningAvailable: true, fastAvailable: false, error: null };
    const options = { repositories: [found, fresh], searching: true, providers: [{ id: 'claude', label: 'Claude' }], presets: [preset], defaultPreset: 'deep', catalog };
    reply({ ...options, token: 'secret' });
    expect(await api.workspaceStartOptions(scope, { provider: 'claude', wait: true })).toEqual({ ok: true, value: options });
    expect(latest()).toEqual({ method: 'GET', path: '/start?provider=claude&wait=1', body: undefined });
    const empty = { repositories: [], searching: false, providers: [], presets: [], defaultPreset: null, catalog: null };
    reply(empty);
    expect(await api.workspaceStartOptions(scope, { wait: false })).toEqual({ ok: true, value: empty });
    expect(latest().path).toBe('/start');
    for (const patch of [{ repositories: Array(201).fill(found) }, { repositories: [{ ...found, repoId: 0 }] }, { repositories: [{ ...fresh, usedAt: undefined }] },
      { searching: 'yes' }, { providers: [{ id: 'claude' }] }, { presets: [preset, preset] }, { defaultPreset: '../x' }, { catalog: undefined },
      { catalog: { ...catalog, provider: 'codex' } }, { catalog: { ...catalog, model: 'missing' } }]) {
      reply({ ...options, ...patch });
      expect(await api.workspaceStartOptions(scope, { provider: 'claude' })).toMatchObject(invalid);
    }
    expect(() => api.workspaceStartOptions(scope, { provider: 'a/b' })).toThrow();
  });

  it('starts once with exactly what was asked for, and waits as long as for a new project', async () => {
    const { api, reply, latest, fetch } = setup();
    const receipt = { task: 1, session: 2, project: 3, repo: 4 };
    const request = { requestId: 'start-1', text: ' Fix it\n', projectId: 3, paths: ['/work/app ', '/work/api'], preset: 'deep',
      agent: { provider: 'claude', model: null, reasoning: 'high', fast: false, permissionMode: null }, files: [{ id: 'file-1', name: ' a.png', size: 12 }] };
    reply({ ...receipt, token: 'secret' });
    expect(await api.workspaceStart(scope, request)).toEqual({ ok: true, value: receipt });
    expect(latest()).toEqual({ method: 'POST', path: '/start', body: request });
    reply(receipt);
    expect((await api.workspaceStart(scope, { requestId: 'start-2', text: 'Hi' })).ok).toBe(true);
    expect(latest().body).toEqual({ requestId: 'start-2', text: 'Hi' });
    for (const bad of [{ ...receipt, project: 9 }, { ...receipt, session: 0 }, { task: 1 }]) {
      reply(bad);
      expect(await api.workspaceStart(scope, request)).toMatchObject(uncertain);
    }
    fetch.mockRejectedValueOnce(new TypeError('Lost'));
    expect(await api.workspaceStart(scope, request)).toMatchObject(uncertain);
    expect(await api.workspaceStart(otherScope, request)).toMatchObject(stale);
    expect(fetch).toHaveBeenCalledTimes(6);

    const file = request.files[0]!;
    for (const patch of [{ requestId: 'a b' }, { text: ' ', files: [] }, { text: 'x'.repeat(64_001) }, { projectId: 0 }, { paths: [] }, { paths: [' '] },
      { paths: Array(21).fill('/x') }, { preset: '' }, { agent: { provider: 'claude' } }, { files: Array(9).fill(file) }, { files: [file, file] },
      { files: [{ ...file, size: 20 * 1024 * 1024 + 1 }] }, { files: [{ ...file, name: '' }] }])
      expect(() => Reflect.apply(api.workspaceStart, api, [scope, { ...request, ...patch }]), JSON.stringify(patch).slice(0, 80)).toThrow();
    expect(fetch).toHaveBeenCalledTimes(6);

    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('Aborted')))));
    const settled = vi.fn();
    const slow = api.workspaceStart(scope, request).then(result => { settled(); return result; });
    await vi.advanceTimersByTimeAsync(129_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await slow).toMatchObject(uncertain);
  });

  it('shows the first message of a task until the engine has sent it', async () => {
    const { api, reply } = setup();
    const start = { requestId: 'start-1', text: 'Fix it', state: 'waiting' };
    for (const value of [start, { ...start, state: 'failed', message: 'Could not clone.' }]) {
      reply({ ...task, start: { ...value, token: 'secret' } });
      expect(await api.workspaceTask(scope, 1)).toEqual({ ok: true, value: { ...task, start: value } });
    }
    for (const value of [null, { ...start, state: 'sent' }, { ...start, text: undefined }, { ...start, message: 7 }, { ...start, requestId: '' }]) {
      reply({ ...task, start: value });
      expect(await api.workspaceTask(scope, 1)).toMatchObject(invalid);
    }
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
    malformed('workspaceSessions', null);
    malformed('workspaceSessions', { taskId: 1, view: 'children' });
    malformed('workspaceSessions', { taskId: 1, view: 'roots', cursor: 'a/b' });
    malformed('workspaceTasks', { projectId: null, session: 4 });
    for (const parentSessionId of [undefined, '4', -1, 0, 1.2, 2]) malformed('workspaceMoveSession', { ...target, parentSessionId });
    for (const input of [null, { ...target, sessionId: 0 }, { ...target, taskId: '1' }]) malformed('workspaceDeleteSession', input);
    for (const input of [target, { ...target, sessionId: -1, confirmStop: true }, { ...target, confirmStop: 'yes' },
      { ...target, confirmStop: true, includeChildren: 'yes' }]) malformed('workspaceArchiveSession', input);
    for (const stopAgents of [[], [2], [3, 3], [0], ['3'], Array.from({ length: 1001 }, (_, i) => i + 3)])
      malformed('workspaceArchiveSession', { ...target, confirmStop: true, stopAgents });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves exact remote branch identities', async () => {
    const { api, reply, latest } = setup();
    const local = { name: 'main', current: true, isDefault: true, defaultBase: 'main', heldTaskName: null };
    const remote = { ...local, name: 'upstream/review', ref: 'refs/remotes/upstream/review', remoteBranch: 'review', current: false, isDefault: false };
    const read = () => api.workspaceBranches(scope, { repoId: 1, query: 'topic review', limit: 2, includeRemote: true });
    reply([remote, local]);
    expect(await read()).toEqual({ ok: true, value: [remote, local] });
    expect(latest()).toMatchObject({ method: 'GET', path: '/branches?repoId=1&query=topic+review&limit=2&includeRemote=true' });
    for (const rows of [[{ ...remote, ref: 'refs/heads/other' }], [{ ...remote, remoteBranch: 'other' }], [local, local, local]]) {
      reply(rows);
      expect(await read()).toMatchObject(invalid);
    }
  });

  it('reads projects with what goes on in them, and checks their names', async () => {
    const { api, latest, reply } = setup();
    for (const name of ['', ' ', 'x'.repeat(101)]) expect(() => api.workspaceProjectNameAvailability(scope, name)).toThrow();
    reply({ available: false });
    expect(await api.workspaceProjectNameAvailability(scope, '  Taken & archived  ')).toEqual({ ok: true, value: { available: false } });
    expect(latest().path).toBe('/projects/name-availability?name=Taken+%26+archived');
    reply({ available: 'yes' });
    expect(await api.workspaceProjectNameAvailability(scope, 'Check')).toMatchObject(invalid);
    const project = { id: 1, name: 'One', agentInstructions: null };
    const page = { items: [project], nextCursor: '1', earlier: true, changes, activity: { running: 3, attention: 1, projects: { 1: { running: 2, attention: 0 } } } };
    const read = () => api.workspaceProjects(scope, { limit: 1, project: 1 });
    reply({ ...page, private: 'discard' });
    expect(await read()).toEqual({ ok: true, value: page });
    expect(latest().path).toBe('/projects?limit=1&project=1');
    for (const counts of [null, {}, { running: -1, attention: 0 }, { running: 1, attention: 1.5 }, { running: 0, attention: '0' }]) {
      reply({ ...page, activity: { ...page.activity, projects: { 1: counts } } });
      expect(await read()).toMatchObject(invalid);
    }
    for (const patch of [{ activity: undefined }, { changes: 'x' }, { earlier: undefined }, { items: [project, project] }]) {
      reply({ ...page, ...patch });
      expect(await read()).toMatchObject(invalid);
    }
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
    reply({ taskId: 1, running: 0, sessions: 1, terminals: 0, unpushed: 0, actions: 0, apps: 0, uncommitted: 0 });
    expect((await api.workspaceClosePreview(scope, 1)).ok).toBe(true);
    reply(task);
    expect((await api.workspaceReopenTask(scope, 1)).ok).toBe(true);
    reply([task]);
    expect(await api.workspaceSearchTasks(scope, { projectId: 4, query: 'Task', state: 'active' })).toMatchObject(invalid);
  });

  it('shows what the engine says about a refusal, and never repeats it', async () => {
    const { api, fetch, reply, latest } = setup();
    const said = { code: 'project-busy', message: 'A task opened while this project was being deleted.' };
    const changed = 'The workspace has changed in the meantime. Look again before you repeat this.';
    const cases = [
      { body: JSON.stringify({ ...said, diagnostic: 'private' }), reason: said.code, message: said.message },
      { body: JSON.stringify({ code: 7, message: '' }), message: changed },
      { body: '{', message: changed }, { body: 'null', message: changed },
      { body: JSON.stringify(said), type: 'text/html', message: changed },
      { body: ' '.repeat(4096) + JSON.stringify(said), message: changed },
      { body: '', status: 404, message: 'The selected resource no longer exists.' },
      { body: '', status: 403, message: 'Elevenex could not do that. Try again.' },
    ];
    for (const { body, type, status = 409, message, reason } of cases) {
      fetch.mockResolvedValueOnce(new Response(body, { status, headers: { 'Content-Type': type ?? 'application/json' } }));
      expect(await api.workspaceDeleteProject(scope, 1)).toEqual({ ok: false, error: { code: 'http', status, message, ...(reason ? { reason } : {}) } });
      expect(latest()).toMatchObject({ method: 'POST', path: '/projects/1/delete' });
    }
    reply({ accepted: true }, 201);
    expect((await api.workspaceDeleteProject(scope, 1)).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(cases.length + 1);
  });

  it('reads tasks together with their conversations and drops what it does not know', async () => {
    const { api, reply, latest } = setup();
    const sessions = { items: [session], nextCursor: '2:0', archived: true };
    const read = () => api.workspaceTasks(scope, { projectId: 3, task: 1, session: 2 });
    const page = (item: object) => ({ items: [{ ...item, sessions }], nextCursor: '1', state: 'active', earlier: false, changes });
    const setupIssue = { code: 'external-checkout', message: 'Checked out.', workspacePath: '/work', canUseSnapshot: true };
    for (const extra of [
      {}, { projectRepositoryCount: 2 }, { position: -4.5 },
      { state: 'failed', keptWorkspace: { path: '/work', reason: 'It has changes that are not committed.' } },
      ...['queued', 'fetching', 'waiting', 'checkout', 'sessions'].map(setupStep => ({ state: 'preparing', setupStep })),
      ...['prepare', 'restore-branch', 'new-workspace'].map(workspaceRecovery => ({ setupIssue: { ...setupIssue, workspaceRecovery } })),
      { setupIssue: { ...setupIssue, canExceedWorktreeLimit: true, canUseSavedRef: true, closeFailed: true } },
    ]) {
      reply(page({ ...task, ...extra, token: 'secret' }));
      expect(await read()).toEqual({ ok: true, value: page({ ...task, ...extra }) });
    }
    expect(latest().path).toBe('/tasks?limit=50&projectId=3&task=1&session=2');
    reply(page({ ...task, setupIssue: { ...setupIssue, secret: 'private' } }));
    expect(await read()).toEqual({ ok: true, value: page({ ...task, setupIssue }) });
    const badIssues = [
      { code: 'arbitrary' }, { canUseSnapshot: 'yes' }, { message: 'x'.repeat(501) },
      { closeFailed: 'yes' }, ...[null, 'arbitrary', 1].flatMap(value =>
        [{ workspaceRecovery: value }, { canExceedWorktreeLimit: value }, { canUseSavedRef: value }]),
    ];
    for (const extra of [
      { state: 'unknown' }, { stage: 'done' }, { id: -1 }, { name: 'x'.repeat(161) }, { projectId: 7 },
      { position: null }, { position: '1' }, { projectName: undefined },
      ...[-1, 1.5, '2', null].map(projectRepositoryCount => ({ projectRepositoryCount })),
      ...['refreshing_ref', '', null, 3].map(setupStep => ({ setupStep })),
      ...badIssues.map(fields => ({ setupIssue: { ...setupIssue, ...fields } })),
    ]) {
      reply(page({ ...task, ...extra }));
      expect(await read()).toMatchObject(invalid);
    }
    for (const patch of [{ items: Array(101).fill(page(task).items[0]) }, { nextCursor: '/' }, { state: 'finishing' }, { changes: 7 },
      { items: [{ ...task, sessions: { ...sessions, items: [{ ...session, taskId: 9 }] } }] }, { items: [task] }]) {
      reply({ ...page(task), ...patch });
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

  it('validates commit previews and sends exactly what was selected', async () => {
    const { api, latest, reply } = setup();
    const file = { path: ' spaced file.txt ', status: 'M', add: 3, del: 1, staged: true };
    const preview = {
      taskId: 1, revision: 'a'.repeat(64), items: [file], nextCursor: null, matches: 1, total: 1, unstaged: 0,
      selected: { files: 1, add: 3, del: 1, staged: 1, unstaged: 0 }, running: [],
    };
    const summary = { taskId: 1, branch: 'work', upstream: null, ahead: 1, behind: 0, files: 0, additions: 0, deletions: 0, conflicted: false, changesRevision: 'b'.repeat(64) };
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
    reply({ ...summary, commitPhase: 'pushing' });
    expect(await api.workspaceGit(scope, 1)).toEqual({ ok: true, value: { ...summary, commitPhase: 'pushing' } });
    for (const invalidRevision of [undefined, '', 'x'.repeat(64), 123, 'a'.repeat(65)]) {
      reply({ ...summary, changesRevision: invalidRevision });
      expect(await api.workspaceGit(scope, 1)).toMatchObject(invalid);
    }
  });

  it('confines session archive, restoration, deletion and parent moves to their task and scope', async () => {
    const { api, latest, reply, fetch, client } = setup();
    const consent = { confirmStop: true, stopAgents: [3, 4], includeChildren: true };
    reply({ accepted: true });
    expect((await api.workspaceArchiveSession(scope, { ...target, ...consent })).ok).toBe(true);
    expect(latest()).toEqual({ method: 'POST', path: '/tasks/1/sessions/2/archive', body: consent });
    reply({ ...session, canDelete: true, private: 'discard' });
    expect(await api.workspaceRestoreSession(scope, target)).toEqual({ ok: true, value: { ...session, canDelete: true } });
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

  it('holds each view of the conversations to what was asked for', async () => {
    const { api, reply, latest } = setup();
    const child = { ...session, id: 5, parentSessionId: 2, order: 3, childCount: 1, status: 'running', commandCount: 2 };
    const children = () => api.workspaceSessions(scope, { taskId: 1, view: 'children', parentSessionId: 2, cursor: '3:20', limit: 1 });
    reply({ items: [child], nextCursor: '2:12' });
    expect(await children()).toEqual({ ok: true, value: { items: [child], nextCursor: '2:12' } });
    expect(latest().path).toBe('/tasks/1/sessions?limit=1&cursor=3%3A20&view=children&parent=2');
    for (const extra of [{ parentSessionId: 4 }, { taskId: 9 }, { childCount: -1 }, { commandCount: 1.5 }, { order: '2' },
      { status: 'idle' }, { canDelete: 'yes' }, { status: 'archived' }, { parentSessionId: 5 }]) {
      reply({ items: [{ ...child, ...extra }], nextCursor: null });
      expect(await children()).toMatchObject(invalid);
    }
    reply({ items: [child, { ...child, id: 6 }], nextCursor: null });
    expect(await children()).toMatchObject(invalid);
    reply({ items: [child], nextCursor: null });
    expect(await api.workspaceSessions(scope, { taskId: 1, view: 'roots' })).toMatchObject(invalid);
    // An archived one may still have a parent.
    const archived = { items: [{ ...child, status: 'archived', archivedAt: '2026-11-01' }], nextCursor: null };
    reply(archived);
    expect(await api.workspaceSessions(scope, { taskId: 1, view: 'archived' })).toEqual({ ok: true, value: archived });
    reply({ items: [session], nextCursor: null });
    expect(await api.workspaceSessions(scope, { taskId: 1, view: 'archived' })).toMatchObject(invalid);
  });
});
