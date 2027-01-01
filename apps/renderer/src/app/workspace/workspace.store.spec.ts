import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BackendApi, BackendClientState, BackendResult, ElevenexBridge, EnvironmentContext, EnvironmentSelection, EnvironmentSnapshot, WorkspaceCreateTask, WorkspaceFolder,
  WorkspaceProject, WorkspaceProjectDetail, WorkspaceSession, WorkspaceTask, WorkspaceTaskRecovery, WorkspaceViewState,
} from '@elevenex/shared';
import { WorkspaceRowsFixture } from '../../../preview/workspace-rows-fixture';
import { BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { SessionChatDrafts } from '../session-chat/session-chat-drafts';
import { taskPage, workspaceSession, workspaceTask } from '../testing/samples';
import { WorkspaceStore } from './workspace.store';
import { WorkspaceDialogsComponent } from './workspace-dialogs.component';
import { PanelToolIntents } from './panel-tool-intents';
import { WorkspaceNavigationComponent } from './workspace-navigation.component';

const project: WorkspaceProject = { id: 1, name: 'Project', agentInstructions: null };
const task = workspaceTask(3, { repoId: 2, name: 'Task', branchName: 'task' });
const session = workspaceSession(5, 3, { name: 'Session', provider: 'claude' });
const detail: WorkspaceProjectDetail = { project, repositories: { items: [{ id: 2, projectId: 1, name: 'repo', path: '/repo', defaultBase: 'main' }], nextCursor: null } };
const page = <T>(items: readonly T[]) => ({ items, nextCursor: null });
const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const refused = (message: string): BackendResult<never> => ({ ok: false, error: { code: 'http', status: 409, message } });
const local = { kind: 'local' } as const;

async function settle(): Promise<void> { for (let index = 0; index < 15; index++) await Promise.resolve(); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

/** The store on an engine in memory: what is changed there is read and pushed like the real one does. */
function setup() {
  let listener!: (state: BackendClientState) => void;
  const engine = new WorkspaceRowsFixture();
  engine.tasks = [task]; engine.sessions = [session];
  let listed: readonly WorkspaceProject[] = [project];
  const changed = (id: number, patch: Partial<WorkspaceTask>) => { engine.patchTask(id, patch); return ok(engine.tasks.find(row => row.id === id)!); };
  const bridge = {
    environmentStatus: vi.fn(async (): Promise<EnvironmentSnapshot> => ({ selection: local, context: { projectId: null, taskId: null, sessionId: null, draft: '', cursor: null }, connection: null, challenge: null, forwards: [] })),
    saveEnvironmentContext: vi.fn(async (context: EnvironmentContext, selection: EnvironmentSelection) => ({ selection, context, connection: null, challenge: null, forwards: [] })),
    backendClientState: vi.fn(async () => ({ revision: 1, scope: { id: 'scope', environment: local } })),
    onBackendClientChanged: vi.fn((fn: (state: BackendClientState) => void) => { listener = fn; return vi.fn(); }),
    workspaceEvents: vi.fn<BackendApi['workspaceEvents']>((_scope, watch, receive) => engine.follow(watch, receive)),
    workspaceProjects: vi.fn<BackendApi['workspaceProjects']>(async (_scope, query) => {
      const from = query.project === undefined || listed.slice(0, 50).some(row => row.id === query.project) ? 0 : Math.max(0, listed.findIndex(row => row.id === query.project));
      return ok({ items: listed.slice(from, from + 50), nextCursor: null, earlier: from > 0, activity: engine.activity(), changes: engine.at() });
    }),
    workspaceTasks: vi.fn<BackendApi['workspaceTasks']>(async (_scope, query) => engine.readTasks(query)),
    workspaceSessions: vi.fn<BackendApi['workspaceSessions']>(async (_scope, query) => engine.readSessions(query)),
    workspaceProjectNameAvailability: vi.fn(async (_scope: string, _name: string) => { void _scope; void _name; return ok({ available: true }); }),
    workspaceProject: vi.fn(async () => ok(detail)),
    workspaceCreateProject: vi.fn(async () => ok(detail)),
    workspaceDeleteProject: vi.fn(async (): Promise<BackendResult<{ readonly accepted: true }>> => ok({ accepted: true })),
    workspaceFolders: vi.fn(async (): Promise<BackendResult<readonly WorkspaceFolder[]>> => ok([])),
    workspaceBranches: vi.fn<BackendApi['workspaceBranches']>(async () => ok([{ name: 'main', current: false, isDefault: true, defaultBase: 'main', heldTaskName: null }])),
    workspaceTask: vi.fn<BackendApi['workspaceTask']>(async (_scope, id) => { const row = engine.tasks.find(row => row.id === id); return row ? ok(row) : refused('Missing'); }),
    workspaceCreateTask: vi.fn<(scope: string, input: WorkspaceCreateTask) => Promise<BackendResult<WorkspaceTask>>>(async (_scope, { name }) => {
      const created = workspaceTask(20, { repoId: 2, name, state: 'preparing', setupStep: 'queued', position: -1 });
      engine.tasks = [created, ...engine.tasks];
      return ok(created);
    }),
    workspaceRetryTask: vi.fn<(scope: string, id: number, recovery?: WorkspaceTaskRecovery) => Promise<BackendResult<WorkspaceTask>>>(async (_scope, id) => changed(id, { state: 'preparing', setupIssue: undefined })),
    workspaceSetStage: vi.fn<BackendApi['workspaceSetStage']>(async (_scope, { taskId, stage }) => changed(taskId, { stage })),
    workspaceKeepTaskOpen: vi.fn<BackendApi['workspaceKeepTaskOpen']>(async (_scope, id) => changed(id, { temporary: undefined })),
    workspaceFinishTask: vi.fn<BackendApi['workspaceFinishTask']>(async (_scope, { taskId }) => changed(taskId, { state: 'finished', archivedAt: 'now' })),
    workspaceReopenTask: vi.fn<BackendApi['workspaceReopenTask']>(async (_scope, id) => changed(id, { state: 'ready', archivedAt: null })),
    workspaceCreateSession: vi.fn<BackendApi['workspaceCreateSession']>(async (_scope, { taskId }) => {
      const created = workspaceSession(6, taskId, { canDelete: true });
      engine.sessions = [...engine.sessions, created];
      return ok(created);
    }),
    workspaceDeleteSession: vi.fn<BackendApi['workspaceDeleteSession']>(async (_scope, { sessionId }) => {
      engine.sessions = engine.sessions.filter(row => row.id !== sessionId).map(row => row.parentSessionId === sessionId ? { ...row, parentSessionId: undefined } : row);
      return ok({ accepted: true });
    }),
    workspaceArchiveSession: vi.fn<BackendApi['workspaceArchiveSession']>(async (_scope, { sessionId, includeChildren }) => {
      engine.sessions = engine.sessions.map(row => row.id === sessionId || includeChildren && row.parentSessionId === sessionId ? { ...row, status: 'archived' as const, archivedAt: 'now' } : row);
      return ok({ accepted: true });
    }),
    workspaceRestoreSession: vi.fn<BackendApi['workspaceRestoreSession']>(async (_scope, { sessionId }) => {
      engine.patchSession(sessionId, { status: 'done', archivedAt: undefined });
      return ok(engine.sessions.find(row => row.id === sessionId)!);
    }),
    workspaceMoveSession: vi.fn<BackendApi['workspaceMoveSession']>(async (_scope, { sessionId, parentSessionId }) => {
      engine.patchSession(sessionId, { parentSessionId: parentSessionId ?? undefined, order: 1 });
      return ok(engine.sessions.find(row => row.id === sessionId)!);
    }),
  } satisfies Partial<ElevenexBridge & BackendApi>;
  TestBed.configureTestingModule({ providers: [PanelToolIntents, WorkspaceStore, SessionChatDrafts, { provide: BACKEND_API, useValue: bridge }, { provide: ELEVENEX_BRIDGE, useValue: bridge }] });
  const store = TestBed.inject(WorkspaceStore);
  store.connect({ id: 'local', name: 'This Mac', kind: 'local', conn: 'live' }, true);
  const start = async () => {
    await settle(); TestBed.tick();
    // Some tests keep a read waiting. That stays visible.
    for (let pass = 0; pass < 80 && store.loading(); pass++) await Promise.resolve();
  };
  /** The window follows what the engine tells. */
  const followed = async () => { TestBed.tick(); await vi.waitFor(() => expect(engine.followers).toBe(1)); };
  return { store, bridge, engine, start, followed, emit: (state: BackendClientState) => listener(state), projects: (rows: readonly WorkspaceProject[]) => { listed = rows; } };
}
const rowsOf = (store: WorkspaceStore, taskId = '3') => store.tasks().find(row => row.id === taskId)?.sessions.map(row => row.id);

afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('agents of a harness in the sidebar', () => {
  it('opens a native sidebar row under its owner without exposing a session reference', async () => {
    const { store, bridge, start } = setup();
    await start();
    store.selectSession({ taskId: '3', sessionId: '5' });
    const source = store.selected()!;
    const agent = { agentId: 'worker', title: 'Review retries', status: 'running' as const, selection: { provider: 'claude' } };
    store.observeNativeAgents({ source: { ...source, scopeId: 'other' }, agents: [agent], history: 'claude:' });
    expect(store.tasks()[0]?.sessions).toHaveLength(1);
    store.observeNativeAgents({ source, agents: [agent], history: 'claude:' });
    const rowId = 'native:5:worker';
    const row = store.tasks()[0]?.sessions.find(row => row.kind === 'native-agent');
    expect(row).toMatchObject({ id: rowId, parentId: '5', status: 'running', title: 'Review retries' });
    expect(store.sessionMentionItems().map(item => item.id)).toEqual(['5']);
    const reads = bridge.workspaceSessions.mock.calls.length;
    store.selectSession({ taskId: '3', sessionId: rowId });
    expect(store.selectedNativeAgent()).toEqual(agent);
    expect(store.selected()).toBe(source);
    expect(store.selectedSessionId()).toBe(rowId);
    expect(bridge.workspaceSessions.mock.calls).toHaveLength(reads);
    store.observeNativeAgents({ source, agents: [{ ...agent, status: 'completed' }], history: 'claude:' });
    expect(store.selectedNativeAgent()?.status).toBe('completed');
    store.observeNativeAgents({ source, agents: [], history: 'claude:rewound' });
    expect(store.selectedNativeAgent()).toBeNull();
    expect(store.selectedSessionId()).toBe('5');
    expect(store.tasks()[0]?.sessions).toHaveLength(1);
  });

  it('keeps identical provider agent IDs scoped to their respective parent conversations', async () => {
    const { store, start, engine } = setup();
    engine.sessions = [session, { ...session, id: 6 }];
    await start();
    for (const id of ['5', '6']) {
      store.selectSession({ taskId: '3', sessionId: id });
      store.observeNativeAgents({ source: store.selected()!, history: 'claude:',
        agents: [{ agentId: 'worker', title: 'Review ' + id, status: 'completed' }] });
    }
    store.selectSession({ taskId: '3', sessionId: 'native:5:worker' });
    expect(store.selected()?.sessionId).toBe(5);
    expect(store.selectedNativeAgent()?.title).toBe('Review 5');
    store.selectSession({ taskId: '3', sessionId: 'native:6:worker' });
    expect(store.selected()?.sessionId).toBe(6);
    expect(store.selectedNativeAgent()?.title).toBe('Review 6');
  });
});

describe('opening the workspace', () => {
  const view: WorkspaceViewState = { panel: 'terminal', panelOpen: true, wideReview: false, closed: false, filter: 'review' };
  function saved(bridge: ReturnType<typeof setup>['bridge'], context: Partial<EnvironmentContext> = {}): EnvironmentSnapshot {
    const snapshot: EnvironmentSnapshot = { selection: local, connection: null, challenge: null, forwards: [], context: {
      projectId: 1, taskId: 3, sessionId: 5, draft: 'keep unsent input', cursor: 'keep event cursor', workspace: view, ...context,
    } };
    bridge.environmentStatus.mockResolvedValue(snapshot);
    return snapshot;
  }

  it('reads projects and tasks at the same time, each once, and follows the task that was open', async () => {
    const { store, bridge, start, followed } = setup();
    saved(bridge, { workspace: { ...view, collapsedTaskIds: [3] } });
    await start(); await followed(); await settle();
    expect([store.activeProject(), store.selectedSession()?.id, store.panel(), store.panelOpen(), store.filter()]).toEqual(['1', 5, 'terminal', true, 'review']);
    expect(store.collapsedTasks().has('3')).toBe(true);
    expect(bridge.workspaceProjects).toHaveBeenCalledExactlyOnceWith('scope', { limit: 50, project: 1 });
    expect(bridge.workspaceTasks).toHaveBeenCalledExactlyOnceWith('scope', { projectId: 1, state: 'active', task: 3, session: 5, limit: 20 });
    expect(bridge.workspaceSessions).not.toHaveBeenCalled();
    expect(bridge.workspaceEvents).toHaveBeenCalledExactlyOnceWith('scope', expect.objectContaining({ task: 3 }), expect.any(Function));
    expect(bridge.saveEnvironmentContext).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 1, taskId: 3, sessionId: 5, draft: 'keep unsent input', cursor: 'keep event cursor' }), local);
  });

  it('goes to the first projects if the saved one is gone, and forgets a conversation that was deleted', async () => {
    const { store, bridge, engine, start, followed } = setup(); saved(bridge, { projectId: 77 });
    engine.sessions = [{ ...session, id: 7 }];
    await start(); await followed();
    expect([store.activeProject(), store.selected(), store.error(), store.restoring()]).toEqual(['all', null, null, false]);
    expect([store.panel(), store.panelOpen()]).toEqual(['terminal', true]);
    expect(store.tasks()).toHaveLength(1);
  });

  it('opens an archived conversation without restoring it', async () => {
    const { store, bridge, engine, start } = setup(); saved(bridge);
    engine.sessions = [{ ...session, status: 'archived', archivedAt: 'now' }];
    engine.readTasks = query => ok({ items: [{ ...task, sessions: { items: query.session === 5 ? engine.sessions : [], nextCursor: null, archived: true } }], nextCursor: null, state: 'active', earlier: false, changes: engine.at() });
    await start();
    expect(store.selectedSession()?.status).toBe('archived');
    expect(bridge.workspaceRestoreSession).not.toHaveBeenCalled();
  });

  it('begins with open tasks although the closed ones were shown last', async () => {
    const { store, bridge, engine, start } = setup(); saved(bridge, { workspace: { ...view, closed: true } });
    engine.tasks = [{ ...task, state: 'finished', archivedAt: 'now' }, workspaceTask(4)];
    await start();
    expect([store.closed(), store.filter(), store.selected()]).toEqual([false, null, null]);
    expect(store.tasks().map(row => row.id)).toEqual(['4']);
    await store.showClosed(true);
    expect(store.tasks().map(row => row.id)).toEqual(['3']);
    store.selectSession({ taskId: '3', sessionId: '5' });
    expect(store.selectedSession()?.id).toBe(5);
    await store.showClosed(false);
    expect([store.closed(), store.selected()]).toEqual([false, null]);
  });

  it('opens each project where it was left, also after the connection was replaced', async () => {
    const { store, bridge, engine, start, emit, projects } = setup();
    projects([project, { ...project, id: 2, name: 'Other' }]);
    engine.tasks = [task, workspaceTask(7, { projectId: 2 })];
    engine.sessions = [session, workspaceSession(9, 7)];
    await start(); await store.selectProject('1');
    store.selectSession({ taskId: '3', sessionId: '5' }); store.setTaskCollapsed('3', true);
    await store.selectProject('2');
    expect(store.selected()).toBeNull();
    store.selectSession({ taskId: '7', sessionId: '9' });
    await store.selectProject('1');
    expect([store.selected()?.sessionId, store.collapsedTasks().has('3')]).toEqual([5, true]);
    emit({ revision: 2, scope: null }); TestBed.tick();
    expect([store.offline(), store.selected()?.sessionId]).toEqual([true, 5]);
    emit({ revision: 3, scope: { id: 'recovered', environment: local } }); TestBed.tick(); await start();
    expect(store.selected()).toEqual({ scopeId: 'recovered', taskId: 3, sessionId: 5 });
    await store.selectProject('2');
    expect(store.selected()?.sessionId).toBe(9);
    TestBed.tick(); await settle();
    expect(bridge.saveEnvironmentContext).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 2, sessionId: 9, workspace: expect.objectContaining({
      collapsedTaskIds: [3], projectSessions: [{ projectId: 1, taskId: 3, sessionId: 5 }, { projectId: 2, taskId: 7, sessionId: 9 }],
    }) }), local);
  });

  it('does not take a person back who has gone somewhere else meanwhile', async () => {
    const { store, bridge, engine, start } = setup(); saved(bridge);
    const first = deferred<void>();
    bridge.workspaceTasks.mockImplementationOnce(async (_scope, query) => { await first.promise; return engine.readTasks(query); });
    await start();
    expect(store.loading()).toBe(true);
    await store.selectProject('all');
    first.resolve(); await settle(); TestBed.tick(); await settle();
    expect([store.activeProject(), store.selected(), store.loading(), store.restoring()]).toEqual(['all', null, false, false]);
  });

  it('keeps saved state when loading fails and resumes on an explicit refresh', async () => {
    const { store, bridge, start } = setup(); saved(bridge);
    bridge.environmentStatus.mockRejectedValueOnce(new Error('Unavailable'));
    await start(); TestBed.tick(); await settle();
    expect(store.resumeError()).toContain('could not be loaded'); expect(bridge.saveEnvironmentContext).not.toHaveBeenCalled();
    await store.refresh(); TestBed.tick(); await settle();
    expect(store.selectedSession()?.id).toBe(5); expect(store.resumeError()).toBeNull();
  });

  it('reports failed saves and retries on the next layout change', async () => {
    const { store, bridge, start } = setup(); await start(); TestBed.tick(); await settle();
    bridge.saveEnvironmentContext.mockRejectedValueOnce(new Error('Disk unavailable'));
    store.selectPanel('code'); TestBed.tick(); await settle();
    expect(store.resumeError()).toContain('could not be saved');
    store.setPanelOpen(true); TestBed.tick(); await settle();
    expect(store.resumeError()).toBeNull();
    expect(bridge.saveEnvironmentContext).toHaveBeenLastCalledWith(expect.objectContaining({ workspace: expect.objectContaining({ panel: 'code', panelOpen: true }) }), { kind: 'local' });
  });

  it('starts anew on another machine', async () => {
    const { store, bridge, engine, start, emit } = setup(); await start();
    store.selectSession({ taskId: '3', sessionId: '5' }); await store.showClosed(true);
    const selection = { kind: 'remote', hostId: 'other' } as const;
    bridge.environmentStatus.mockResolvedValue({ selection, connection: null, challenge: null, forwards: [], context: { projectId: null, taskId: null, sessionId: null, draft: '', cursor: null } });
    engine.tasks = [workspaceTask(40)];
    store.connect({ id: 'other', name: 'Other server', kind: 'ssh', conn: 'live' }, true);
    expect(store.tasks()).toEqual([]);
    emit({ revision: 2, scope: { id: 'other-scope', environment: selection } }); TestBed.tick(); await start();
    expect([store.closed(), store.selected(), store.tasks().map(row => row.id)]).toEqual([false, null, ['40']]);
  });
});

describe('what the engine tells', () => {
  it('coalesces resets during a slow read and follows up once for changes that overtook it', async () => {
    const { store, bridge, engine, start, followed, projects } = setup();
    await start(); await followed();
    const slow = deferred<void>();
    bridge.workspaceTasks.mockImplementationOnce(async (_scope, query) => { await slow.promise; return engine.readTasks(query); });
    engine.announce({ reset: true });
    projects([{ ...project, name: 'Latest' }]);
    for (let i = 0; i < 10; i++) engine.announce({ projects: true });
    expect(store.loading()).toBe(false);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(2);
    slow.resolve(); await settle(); await settle();
    expect(store.projects()[0]?.name).toBe('Latest');
    expect(bridge.workspaceProjects).toHaveBeenCalledTimes(3);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(3);
    expect(bridge.workspaceEvents).toHaveBeenCalledTimes(1);
  });

  it('shares simultaneous refreshes and keeps a newer selection and live counts', async () => {
    const { store, bridge, engine, start, followed } = setup();
    engine.sessions = [session, workspaceSession(6, 3)];
    await start(); store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    const slow = deferred<void>();
    bridge.workspaceTasks.mockImplementationOnce(async (_scope, query) => {
      const before = engine.readTasks(query);
      await slow.promise;
      return before;
    });
    const first = store.refresh(), second = store.refresh();
    store.selectSession({ taskId: '3', sessionId: '6' });
    engine.patchSession(6, { status: 'running' });
    await settle();
    expect(store.loading()).toBe(true);
    slow.resolve(); await Promise.all([first, second]);
    expect([store.loading(), store.selectedSession()?.id, store.selectedSession()?.status, store.activity().running]).toEqual([false, 6, 'running', 1]);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(2);
    expect(bridge.workspaceProjects).toHaveBeenCalledTimes(2);
  });

  it('shows rows, counts and git as they change, without reading anything', async () => {
    const { store, bridge, engine, start, followed, projects } = setup();
    projects([project, { ...project, id: 2, name: 'Other' }]);
    engine.tasks = [task, workspaceTask(7, { projectId: 2 })];
    engine.sessions = [session, workspaceSession(9, 7)];
    await start(); await store.selectProject('1');
    store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    const reads = bridge.workspaceTasks.mock.calls.length;
    engine.patchSession(5, { status: 'running', commandCount: 2 });
    engine.patchSession(9, { status: 'attention' });
    engine.patchTask(3, { name: 'Renamed' });
    engine.announce({ git: { taskId: 3, branch: 'task', upstream: null, ahead: 1, behind: 0, files: 2, additions: 1, deletions: 0, conflicted: false, changesRevision: 'a'.repeat(64) } });
    expect(store.selectedTask()?.name).toBe('Renamed');
    expect(store.tasks()[0]?.sessions[0]).toMatchObject({ status: 'running', commands: 2 });
    expect(store.counts().running).toBe(1);
    expect(store.allProjectActivity()).toMatchObject({ running: 1, attention: 1 });
    expect(store.projects().map(tile => [tile.running, tile.attention])).toEqual([[1, 0], [0, 1]]);
    expect(store.shownGit()?.summary?.ahead).toBe(1);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(reads);
    store.selectSession({ taskId: '3', sessionId: '5' });
    expect(store.tasks().map(row => row.id)).toEqual(['3']);
  });

  it('leaves a conversation that was deleted and a task that was closed elsewhere', async () => {
    const { store, engine, start, followed } = setup();
    engine.sessions = [session, workspaceSession(6, 3)];
    await start(); store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    engine.sessions = engine.sessions.slice(1);
    expect([store.selected(), rowsOf(store)]).toEqual([null, ['6']]);
    store.selectSession({ taskId: '3', sessionId: '6' });
    engine.patchTask(3, { state: 'finished', archivedAt: 'now' });
    expect([store.selected(), store.tasks()]).toEqual([null, []]);
  });

  it('reads everything again after a gap, and keeps what is open', async () => {
    const { store, bridge, engine, start, followed } = setup();
    await start(); store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    const reads = bridge.workspaceTasks.mock.calls.length;
    engine.announce({ reset: true }); await settle();
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(reads + 1);
    expect(bridge.workspaceTasks).toHaveBeenLastCalledWith('scope', expect.objectContaining({ task: 3, session: 5 }));
    expect([store.selected()?.sessionId, store.loading(), store.readings()]).toEqual([5, false, 2]);
  });

  it('reads after a gap as soon as nothing else is being read, and again if that fails', async () => {
    const { store, bridge, engine, start, followed, projects } = setup();
    await start(); await followed();
    // Somebody goes through the projects while the window hears of the gap.
    const page = deferred<Awaited<ReturnType<BackendApi['workspaceTasks']>>>();
    bridge.workspaceTasks.mockImplementationOnce(() => page.promise);
    const going = store.selectProject('1');
    await settle();
    expect(store.loading()).toBe(true);
    projects([{ ...project, name: 'Renamed' }]);
    engine.announce({ reset: true });
    page.resolve(engine.readTasks({ projectId: 1, state: 'active', limit: 50 }));
    await going; TestBed.tick(); await settle();
    expect(store.projects().map(item => item.name)).toEqual(['Renamed']);

    vi.useFakeTimers();
    projects([{ ...project, name: 'Renamed again' }]);
    bridge.workspaceProjects.mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'No connection.' } });
    engine.announce({ projects: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(store.projects().map(item => item.name)).toEqual(['Renamed']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.projects().map(item => item.name)).toEqual(['Renamed again']);
    const reads = bridge.workspaceProjects.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bridge.workspaceProjects.mock.calls).toHaveLength(reads);
  });

  it('surfaces a refused background read without polling or hiding the task page', async () => {
    const { store, bridge, engine, start, followed } = setup();
    await start(); await followed();
    vi.useFakeTimers();
    bridge.workspaceTasks.mockResolvedValueOnce(refused('Access denied'));
    engine.announce({ reset: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(2);
    expect([store.loading(), store.error(), store.tasks()[0]?.id]).toEqual([false, 'Access denied', '3']);
    await store.refresh();
    expect(store.error()).toBeNull();
  });
  it('follows nothing while the window cannot be seen, and goes on where it was', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { store, bridge, engine, start, followed } = setup();
    await start(); await followed();
    hidden.mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange')); TestBed.tick();
    expect(engine.followers).toBe(0);
    const at = engine.at();
    hidden.mockReturnValue(false); document.dispatchEvent(new Event('visibilitychange')); await followed();
    expect(bridge.workspaceEvents.mock.lastCall?.[1].after).toBe(at);
    expect(store.tasks()).toHaveLength(1);
  });

  it('shows a terminal that an agent opened only to somebody who looks at that conversation', async () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const { store, engine, start, followed } = setup(); await start();
    store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    const opened = [{ runId: 'run-1', taskId: 3, sessionId: 5 }];
    engine.announce({ opened });
    expect(store.terminalLink()).toBeNull();
    focus.mockReturnValue(true);
    engine.announce({ opened: [{ ...opened[0]!, sessionId: 9 }] });
    expect(store.terminalLink()).toBeNull();
    engine.announce({ opened });
    expect(store.terminalLink()).toMatchObject({ runId: 'run-1', sessionId: 5 });
    expect([store.panel(), store.panelOpen()]).toEqual(['terminal', true]);
  });
});

describe('going through projects and tasks', () => {
  it('refreshes an older task page in place until Newest tasks is requested', async () => {
    const { store, bridge, engine, emit, start } = setup();
    const older = workspaceTask(50), olderSession = workspaceSession(60, 50);
    bridge.workspaceTasks.mockImplementation(async (_scope, query) =>
      query.cursor || query.task === 50
        ? ok(taskPage([[older, [olderSession]]], { earlier: true, changes: engine.at() }))
        : ok(taskPage([[task, [session]]], { nextCursor: 'next', changes: engine.at() })));
    await start(); store.selectSession({ taskId: '3', sessionId: '5' });
    await store.loadTasks('next');
    expect(store.selected()).toBeNull();
    await store.refresh();
    expect(store.tasks()[0]?.id).toBe('50');
    emit({ revision: 2, scope: null }); TestBed.tick();
    emit({ revision: 3, scope: { id: 'back', environment: local } }); TestBed.tick(); await start();
    expect(bridge.workspaceTasks).toHaveBeenLastCalledWith('back', { projectId: null, state: 'active', task: 50, limit: 20 });
    store.selectSession({ taskId: '50', sessionId: '60' });
    await store.loadTasks();
    expect([store.taskPage(), store.tasks()[0]?.id]).toEqual([false, '3']);
  });

  it('releases the loading indicator when a link supersedes a pending task list', async () => {
    const { store, bridge, engine, projects, start } = setup();
    projects([project, { ...project, id: 2 }]);
    await start();
    const delayed = deferred<void>();
    bridge.workspaceTasks.mockImplementationOnce(async (_scope, query) => { await delayed.promise; return engine.readTasks(query); });
    const navigating = store.selectProject('2');
    expect([store.loading(), store.tasks()]).toEqual([true, []]);
    await store.openSession('scope', { taskId: 99, sessionId: 999 });
    delayed.resolve(); await navigating;
    expect(store.loading()).toBe(false);
    expect(store.error()).toContain('no longer available');
  });

  it('keeps the rows that stay while a project is read, and says why if it cannot be', async () => {
    const { store, bridge, engine, start, projects } = setup();
    projects([project, { ...project, id: 2 }]);
    engine.tasks = [task, workspaceTask(4), workspaceTask(7, { projectId: 2 })];
    await start(); store.selectSession({ taskId: '3', sessionId: '5' });
    const kept = store.tasks().slice(0, 2), selected = store.selected();
    const answer = deferred<Awaited<ReturnType<BackendApi['workspaceTasks']>>>();
    bridge.workspaceTasks.mockReturnValueOnce(answer.promise);
    const selecting = store.selectProject('1');
    expect([store.loading(), store.tasks(), store.selected()]).toEqual([true, kept, selected]);
    answer.resolve(refused('Unavailable')); await selecting;
    expect([store.error(), store.tasks()]).toEqual(['Unavailable', kept]);
    await store.selectProject('all');
    expect(store.tasks().map(row => row.id)).toEqual(['3', '4', '7']);
    expect(store.tasks()[0]).toBe(kept[0]);
    await store.selectProject('2');
    expect([store.selected(), store.tasks().map(row => row.id)]).toEqual([null, ['7']]);
  });

  it('shows the last project that was picked, whatever answers first', async () => {
    const { store, bridge, engine, start, projects } = setup();
    projects([project, { ...project, id: 2 }]); await start();
    const slow = deferred<void>();
    bridge.workspaceTasks.mockImplementationOnce(async (_scope, query) => { await slow.promise; return engine.readTasks(query); });
    const first = store.selectProject('1');
    await store.selectProject('2');
    slow.resolve(); await first;
    expect([store.activeProject(), store.tasks()]).toEqual(['2', []]);
  });

  it('keeps the active outline mounted through disjoint project reads, failures and interrupted returns', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const { store, bridge, start, projects, engine } = setup();
    projects([project, { ...project, id: 2 }]);
    await start();
    const fixture = TestBed.createComponent(WorkspaceNavigationComponent);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const list = root.querySelector('ex-task-list')!;
    const row = root.querySelector<HTMLElement>('[data-task-id="3"]')!;
    row.querySelector<HTMLButtonElement>('header .toggle')!.click();
    fixture.detectChanges();
    for (const fails of [false, true]) {
      let resolve!: (value: Awaited<ReturnType<BackendApi['workspaceTasks']>>) => void;
      bridge.workspaceTasks.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
      const pending = store.selectProject('2'); fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('ex-task-list')).toBe(list);
      expect(row.isConnected).toBe(true);
      expect(row.closest('[inert]')).not.toBeNull();
      expect(list.querySelector('[role="status"]')!.closest('[inert]')).toBeNull();
      expect(list.querySelector('p.empty')!.closest('[inert]')).not.toBeNull();
      resolve(fails ? { ok: false, error: { code: 'transport', message: 'Offline' } } : engine.readTasks({ projectId: 2 }));
      await pending; fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('ex-task-list')).toBe(list);
      await store.selectProject('1'); fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-task-id="3"]')).toBe(row);
      expect(row.closest('[inert]')).toBeNull();
      expect(row.querySelector('header .toggle')!.getAttribute('aria-expanded')).toBe('false');
    }
    fixture.destroy();
  });

  it('names the repository of a task only where a project has several', async () => {
    const { store, engine, start, followed } = setup(); await start(); await followed();
    expect(store.tasks()[0]?.repo).toBeUndefined();
    engine.patchTask(3, { projectRepositoryCount: 2 });
    expect(store.tasks()[0]?.repo).toBe('repository');
  });

  it('opens a conversation outside of what is listed, unless somebody goes elsewhere meanwhile', async () => {
    const { store, bridge, engine, start } = setup();
    engine.sessions = [...Array.from({ length: 30 }, (_, index) => workspaceSession(100 + index, 3)), session].sort((a, b) => a.id - b.id);
    await start(); store.selectSession({ taskId: '3', sessionId: '120' });
    expect(rowsOf(store)).not.toContain('5');
    expect(await store.openLinkedSession(store.selected()!, { sessionId: 5 })).toMatchObject({ taskId: 3, sessionId: 5 });
    expect(store.selectedSession()?.id).toBe(5);
    const slow = deferred<void>();
    bridge.workspaceTasks.mockImplementationOnce(async (_scope, query) => { await slow.promise; return engine.readTasks(query); });
    const pending = store.openLinkedSession(store.selected()!, { sessionId: 101 });
    store.selectSession({ taskId: '3', sessionId: '120' });
    slow.resolve();
    expect(await pending).toBeNull();
    expect(store.selectedSession()?.id).toBe(120);
  });

  it('opens a conversation of another task, also of a closed one, which stays closed', async () => {
    const { store, bridge, engine, start } = setup();
    engine.tasks = [task, workspaceTask(2, { state: 'finished', archivedAt: 'now' })];
    engine.sessions = [session, workspaceSession(4, 2, { status: 'archived' })];
    engine.readTasks = (read => query => {
      const reply = read.call(engine, query);
      return reply.ok ? ok({ ...reply.value, items: reply.value.items.map(row => row.id !== 2 ? row : { ...row, sessions: { ...row.sessions, items: query.session === 4 ? [engine.sessions[1]!] : [] } }) }) : reply;
    })(engine.readTasks);
    await start(); store.selectSession({ taskId: '3', sessionId: '5' });
    expect(await store.openLinkedSession(store.selected()!, { taskId: 2, sessionId: 4 })).toMatchObject({ taskId: 2, sessionId: 4 });
    expect([store.closed(), store.selectedSession()?.status]).toEqual([true, 'archived']);
    expect([bridge.workspaceRestoreSession, bridge.workspaceReopenTask].map(call => call.mock.calls.length)).toEqual([0, 0]);
  });

  it('retains task disclosures across project navigation and resource mutations, and releases them with the backend scope', async () => {
    const {store,start,emit} = setup(); await start();
    const disclosures = new Map([['3',{taskId:'3',cap:5,hiddenIds:['old']}]]);
    store.sessionDisclosures.set(disclosures);
    await store.selectProject('1'); expect(store.sessionDisclosures()).toBe(disclosures);
    await store.selectProject('all'); expect(store.sessionDisclosures()).toBe(disclosures);
    await store.createSession('3'); expect(store.sessionDisclosures()).toBe(disclosures);
    await store.archiveSession({taskId:'3',session:{id:'5',status:'queued'}}); expect(store.sessionDisclosures()).toBe(disclosures);
    await store.refresh(); expect(store.sessionDisclosures()).toBe(disclosures);
    emit({revision:2,scope:null}); TestBed.tick(); expect(store.sessionDisclosures().size).toBe(1); expect(store.offline()).toBe(true);
  });

  it('does not send old resource IDs after the backend scope changes', async () => {
    const { store, bridge, emit, start } = setup(); await start();
    store.selectSession({ taskId: '3', sessionId: '5' });
    emit({ revision: 2, scope: { id: 'other', environment: { kind: 'local' } } });
    await store.createSession('3');
    expect(bridge.workspaceCreateSession).not.toHaveBeenCalled();
    TestBed.tick(); await settle();
    expect(store.selected()).toBeNull();
  });
});

describe('setting up a task', () => {
  const draft = { title: 'New task', branch: 'new-task', base: 'main', existing: false, workspace: 'auto' } as const;
  const failed = { state: 'failed', setupIssue: { code: 'external-checkout', message: 'The branch is checked out elsewhere.', canUseSnapshot: true } } as const;

  it('shows each step as it happens and opens the conversation that the engine makes', async () => {
    const { store, bridge, engine, start, followed } = setup(); await start(); await followed();
    await store.openNewTask(); await store.createTask(draft);
    expect(store.pendingTask()).toMatchObject({ id: 20, setupStep: 'queued' });
    TestBed.tick(); await followed();
    engine.patchTask(20, { setupStep: 'checkout' });
    expect(store.pendingTask()?.setupStep).toBe('checkout');
    engine.sessions = [...engine.sessions, workspaceSession(30, 20)];
    engine.patchTask(20, { state: 'ready', setupStep: undefined });
    TestBed.tick();
    expect([store.pendingTask(), store.selected()]).toEqual([null, { scopeId: 'scope', taskId: 20, sessionId: 30 }]);
    expect([bridge.workspaceTask, bridge.workspaceCreateSession].map(call => call.mock.calls.length)).toEqual([0, 0]);
  });

  it('repeats a failed setup only as a person chose, and only as it is offered', async () => {
    const { store, bridge, engine, start, followed } = setup(); await start(); await followed();
    await store.openNewTask(); await store.createTask(draft); TestBed.tick(); await followed();
    engine.patchTask(20, failed);
    expect(store.pendingTask()?.setupIssue?.message).toBe(failed.setupIssue.message);
    await store.retryPreparation('exceed-worktree-limit'); await store.retryPreparation('use-saved-ref');
    expect(bridge.workspaceRetryTask).not.toHaveBeenCalled();
    await store.retryPreparation('use-existing');
    expect(bridge.workspaceRetryTask).toHaveBeenLastCalledWith('scope', 20, 'use-existing', undefined);
    expect(store.pendingTask()?.state).toBe('preparing');
    engine.patchTask(20, { ...failed, setupIssue: { ...failed.setupIssue, canExceedWorktreeLimit: true, canUseSavedRef: true, savedCommit: 'c'.repeat(40) } });
    await store.retryPreparation('use-saved-ref');
    expect(bridge.workspaceRetryTask).toHaveBeenLastCalledWith('scope', 20, 'use-saved-ref', 'c'.repeat(40));
    expect(bridge.workspaceCreateTask).toHaveBeenCalledTimes(1);
  });

  it('returns to the same conversation after recovery and ignores retries during preparation', async () => {
    const { store, engine, bridge, start, followed } = setup();
    engine.sessions = [session, workspaceSession(6, 3)];
    await start(); await followed();
    store.selectSession({ taskId: '3', sessionId: '5' });
    engine.patchTask(3, failed);
    store.openEmptyTask('3');
    await store.retryPreparation('snapshot');
    await store.retryPreparation();
    expect(bridge.workspaceRetryTask).toHaveBeenCalledTimes(1);
    engine.patchTask(3, { state: 'ready' }); TestBed.tick();
    expect(store.selected()?.sessionId).toBe(5);
    expect(bridge.workspaceCreateSession).not.toHaveBeenCalled();
  });

  it('does not repeat a setup whose outcome is unknown before it was looked at', async () => {
    const { store, bridge, engine, start, followed } = setup(); await start(); await followed();
    await store.openNewTask(); await store.createTask(draft); TestBed.tick(); await followed();
    engine.patchTask(20, failed);
    bridge.workspaceRetryTask.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Unknown outcome.' } });
    await store.retryPreparation('snapshot'); await store.retryPreparation('snapshot');
    expect(bridge.workspaceRetryTask).toHaveBeenCalledTimes(1); expect(store.mutationUncertain()).toBe(true);
    await store.refresh(); expect(store.mutationUncertain()).toBe(false);
    await store.retryPreparation('snapshot');
    expect(bridge.workspaceRetryTask).toHaveBeenCalledTimes(2);
  });

  it('goes on when somebody leaves it, and does not take them back', async () => {
    const { store, engine, start, followed } = setup(); await start(); await followed();
    await store.openNewTask(); await store.createTask(draft); TestBed.tick(); await followed();
    store.selectSession({ taskId: '3', sessionId: '5' });
    engine.sessions = [...engine.sessions, workspaceSession(30, 20)];
    engine.patchTask(20, { state: 'ready', setupStep: undefined }); TestBed.tick();
    expect([store.pendingTask(), store.selected()?.sessionId, rowsOf(store, '20')]).toEqual([null, 5, ['30']]);
  });
});

describe('new conversations', () => {
  it('opens a local session immediately, coalesces repeated clicks and adopts its draft on confirmation', async () => {
    const { store, bridge, start } = setup(); await start();
    let finish!: (result: BackendResult<WorkspaceSession>) => void;
    bridge.workspaceCreateSession.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const creating = store.createSession('3');
    const starting = store.selectedCreation()!;
    expect(starting.status).toBe('creating'); expect(store.chatOpen()).toBe(true);
    expect(store.selected()).toBeNull(); expect(store.selectedTask()).toEqual(task); expect(store.busy()).toBe(false);
    expect(store.taskSelection()).toEqual({ scopeId: 'scope', taskId: 3 });
    expect(store.tasks()[0]!.sessions.at(-1)).toMatchObject({ id: starting.id, local: true, renderId: starting.id });
    expect(store.sessionMentionItems().some(item => item.id === starting.id)).toBe(false);
    starting.draft.setText('Writing before the server responds');
    await store.createSession('3'); expect(bridge.workspaceCreateSession).toHaveBeenCalledTimes(1);
    finish(ok({ ...session, id: 6 })); await creating;
    expect(store.selectedCreation()).toBeNull();
    expect(store.selected()).toEqual({ scopeId: 'scope', taskId: 3, sessionId: 6 });
    expect(store.tasks()[0]!.sessions.at(-1)).toMatchObject({ id: '6', renderId: starting.id });
    expect(TestBed.inject(SessionChatDrafts).entry({ scopeId: 'scope', taskId: 3, sessionId: 6 })).toBe(starting.draft);
  });

  it('keeps the created row and draft without taking selection back after navigation', async () => {
    const { store, bridge, start } = setup(); await start();
    let finish!: (result: BackendResult<WorkspaceSession>) => void;
    bridge.workspaceCreateSession.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const creating = store.createSession('3'); const starting = store.selectedCreation()!;
    starting.draft.setText('Keep this new conversation');
    store.selectSession({ taskId: '3', sessionId: '5' });
    finish(ok({ ...session, id: 6 })); await creating;
    expect(store.selected()?.sessionId).toBe(5);
    expect(TestBed.inject(SessionChatDrafts).entry({ scopeId: 'scope', taskId: 3, sessionId: 6 }).text()).toBe('Keep this new conversation');
    expect(store.tasks()[0]!.sessions.filter(row => row.id === '6')).toHaveLength(1);
  });

  it('retains failed creation and writing for explicit retry, and never retries an uncertain create', async () => {
    const { store, bridge, start } = setup(); await start();
    bridge.workspaceCreateSession.mockResolvedValueOnce({ ok: false, error: { code: 'http', status: 409, message: 'Task is preparing.' } });
    await store.createSession('3');
    const starting = store.selectedCreation()!; starting.draft.setText('Keep this');
    expect(starting.status).toBe('failed'); expect(starting.error).toBe('Task is preparing.');
    expect(store.error()).toBeNull(); expect(store.mutationUncertain()).toBe(false);
    bridge.workspaceCreateSession.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Unknown.' } });
    await store.retrySessionCreation();
    expect(store.selectedCreation()?.draft).toBe(starting.draft);
    expect(store.selectedCreation()?.status).toBe('unknown');
    await store.createSession('3'); await store.retrySessionCreation(); await store.refresh(); await store.retrySessionCreation();
    expect(bridge.workspaceCreateSession).toHaveBeenCalledTimes(2);
    expect(store.selectedCreation()?.draft.text()).toBe('Keep this');
    // Ambiguity belongs to this local session, rather than disabling unrelated workspace actions.
    expect(store.busy()).toBe(false); expect(store.mutationUncertain()).toBe(false);
  });

  it('rejects a late creation from a replaced backend without adopting its IDs or writing', async () => {
    const { store, bridge, start, emit } = setup(); await start();
    let finish!: (result: BackendResult<WorkspaceSession>) => void;
    bridge.workspaceCreateSession.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const creating = store.createSession('3');
    emit({ revision: 2, scope: { id: 'other', environment: { kind: 'local' } } }); TestBed.tick(); await settle();
    finish(ok({ ...session, id: 99 })); await creating;
    expect(store.selectedCreation()).toBeNull(); expect(store.selected()).toBeNull();
    expect(store.tasks().flatMap(task => task.sessions).some(session => session.id === '99')).toBe(false);
  });
});

describe('dialogs', () => {
  it('checks names against the backend and rejects replies after scope changes or cancellation', async () => {
    const { store, bridge, start, emit } = setup(); await start();
    const provider = store.projectNameProvider();
    const controller = new AbortController();
    bridge.workspaceProjectNameAvailability.mockResolvedValueOnce(ok({ available: false }));
    expect(await provider('Archived name', controller.signal)).toBe(false);
    expect(bridge.workspaceProjectNameAvailability).toHaveBeenCalledWith('scope', 'Archived name');
    let complete!: (result: BackendResult<{ available: boolean }>) => void;
    bridge.workspaceProjectNameAvailability.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const pending = provider('New name', controller.signal);
    emit({ revision: 2, scope: null }); await settle(); TestBed.tick();
    complete(ok({ available: true }));
    await expect(pending).rejects.toThrow('interrupted');
    controller.abort();
    await expect(provider('New name', controller.signal)).rejects.toThrow('interrupted');
    expect(bridge.workspaceProjectNameAvailability).toHaveBeenCalledTimes(2);
  });

  it('keeps deletion progress and cleanup failures focused inside the modal so Escape can dismiss it', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
    const { store, bridge, start } = setup();
    await start();
    await store.selectProject('1');
    let complete!: (result: BackendResult<{readonly accepted: true}>) => void;
    bridge.workspaceDeleteProject.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const fixture = TestBed.createComponent(WorkspaceDialogsComponent);
    fixture.detectChanges();
    store.requestDeleteProject();
    fixture.detectChanges(); await fixture.whenStable();
    document.querySelector<HTMLButtonElement>('ex-delete-project button[variant="danger"]')!.click();
    fixture.detectChanges(); await fixture.whenStable();
    expect(document.activeElement?.getAttribute('role')).toBe('status');
    expect(document.activeElement?.textContent).toContain('Closing tasks');
    expect(document.querySelector('ex-delete-project')?.closest('[aria-busy]')?.hasAttribute('inert')).toBe(true);
    complete({ ok: false, error: { code: 'http', status: 409, message: 'Could not stop all project processes. The project was kept.' } });
    await settle(); fixture.detectChanges(); await fixture.whenStable();
    expect(document.activeElement?.getAttribute('role')).toBe('alert');
    expect(document.activeElement?.textContent).toContain('The project was kept');
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    fixture.detectChanges(); await fixture.whenStable();
    expect(store.dialogOpen()).toBe(false);
    expect(bridge.workspaceDeleteProject).toHaveBeenCalledExactlyOnceWith('scope', project.id);
  });

  it('searches bounded remote branch windows with separate base choices and debounces input', async () => {
    vi.useFakeTimers();
    const { store, bridge, start } = setup(); await start(); await store.openNewTask();
    bridge.workspaceBranches.mockClear();
    store.searchBranches({ repoId: '2', query: 'feature', kind: 'branch' });
    store.searchBranches({ repoId: '2', query: 'feature-299', kind: 'branch' });
    await vi.advanceTimersByTimeAsync(160);
    expect(bridge.workspaceBranches).toHaveBeenCalledTimes(1);
    expect(bridge.workspaceBranches).toHaveBeenCalledWith('scope', { repoId: 2, query: 'feature-299', limit: 50, includeRemote: true });
    expect(store.taskRepositories()[0]?.base).toBe('main');
    const branches = store.branchesFor('2');
    store.searchBranches({ repoId: '2', query: 'main', kind: 'base' });
    await vi.advanceTimersByTimeAsync(160);
    expect(store.branchesFor('2')).toBe(branches);
    expect(store.basesFor('2')).toHaveLength(1);
  });

  it('loads the current task repository first and saves an existing remote branch as planned', async () => {
    const { store, bridge, start } = setup();
    const repository = detail.repositories.items[0]!;
    bridge.workspaceProject.mockResolvedValue({ ok: true, value: {
      ...detail, repositories: page([{ ...repository, id: 7, name: 'Other repository' }, repository]),
    } });
    bridge.workspaceBranches.mockResolvedValue(ok([
      { name: 'origin/main', ref: 'refs/remotes/origin/main', remoteBranch: 'main', current: false, isDefault: true, defaultBase: 'refs/remotes/origin/main', heldTaskName: 'Base task' },
    ]));
    await start();
    store.selectSession({ taskId: '3', sessionId: '5' });
    await store.openNewTask();
    expect(store.draftTaskRepository()).toBe('2');
    expect(bridge.workspaceBranches).toHaveBeenCalledExactlyOnceWith('scope', { repoId: 2, limit: 50, includeRemote: true });
    expect(store.basesFor('2')).toEqual([{ name: 'origin/main', ref: 'refs/remotes/origin/main', remote: true, remoteBranch: 'main', task: 'Base task', isDefault: true }]);
    await store.planTask({ repo: '2', title: 'Continue review', branch: 'refs/remotes/origin/review', existing: true, workspace: 'auto' });
    expect(bridge.workspaceCreateTask).toHaveBeenCalledWith('scope', {
      repoId: 2, name: 'Continue review', branchName: 'refs/remotes/origin/review', mode: 'existing', requestId: expect.any(String),
    });
    expect(bridge.workspaceSetStage).toHaveBeenCalledWith('scope', { taskId: 20, stage: 'planned' });
  });

  it('clears branch search on close, rejects the old reply and retries a failed lookup', async () => {
    vi.useFakeTimers();
    const { store, bridge, start } = setup(); await start(); await store.openNewTask();
    let finish!: (reply: Awaited<ReturnType<BackendApi['workspaceBranches']>>) => void;
    bridge.workspaceBranches.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const lookup = { repoId: '2', query: 'upstream', kind: 'base' as const };
    store.searchBranches(lookup);
    await vi.advanceTimersByTimeAsync(160);
    expect(store.branchLoading()).toBe(true);
    store.closeDialog();
    expect(store.branchLoading()).toBe(false);
    await store.openNewTask();
    finish(ok([{ name: 'old', current: false, isDefault: false, defaultBase: null, heldTaskName: null }]));
    await settle();
    expect(store.basesFor('2')[0]?.name).toBe('main');
    bridge.workspaceBranches.mockResolvedValueOnce({ ok: false, error: { code: 'http', status: 500, message: 'Unavailable' } });
    store.searchBranches(lookup);
    await vi.advanceTimersByTimeAsync(160);
    expect(store.branchLoading()).toBe(false);
    expect(store.branchSearchFailed()).toBe(true);
    bridge.workspaceBranches.mockResolvedValueOnce(ok([{ name: 'upstream/main', current: false, isDefault: false, defaultBase: 'main', heldTaskName: null }]));
    store.searchBranches(lookup);
    await vi.advanceTimersByTimeAsync(160);
    expect(store.branchSearchFailed()).toBe(false);
    expect(store.basesFor('2')[0]?.name).toBe('upstream/main');
  });

  it('retains the outgoing project draft and requests focus on the workspace action after closure', async () => {
    const { store, bridge, start, projects } = setup(); await start();
    const createdProject = { ...project, id: 7, name: 'New project' }, createdDetail = { ...detail, project: createdProject };
    bridge.workspaceCreateProject.mockResolvedValue(ok(createdDetail));
    projects([project, createdProject]);
    bridge.workspaceProject.mockResolvedValue(ok(createdDetail));
    const origin = document.createElement('button');
    store.openNewProject(origin);
    expect(store.dialogFrom()).toBe(origin);
    const draftKey = store.dialogKey();
    await store.createProject({ project: { name: 'New project', repos: [{ id: 'repo', name: 'repo', path: '/repo' }], look: 'letters', hue: 'ocean' }, card: document.createElement('section') });
    expect(store.dialog()).toBe('project'); expect(store.dialogKey()).toBe(draftKey);
    expect(store.dialogOpen()).toBe(false); expect(store.dialogFrom()).toBeNull();
    expect(store.projects().some(project => project.id === '7')).toBe(true);
    expect(bridge.workspaceProject).not.toHaveBeenCalled();
    expect(store.projectCreated()).toBeNull();
    store.dialogClosed();
    expect(bridge.workspaceProject).not.toHaveBeenCalled();
    expect(bridge.workspaceBranches).not.toHaveBeenCalled();
    expect(store.projectCreated()).toBe(7);
    expect(store.dialogOpen()).toBe(false);
    expect(store.dialogKey()).toBe(draftKey);
  });

  it('cancels the post-creation focus request when another project is selected before exit ends', async () => {
    const { store, bridge, start, projects } = setup(); await start();
    const created = { ...project, id: 7, name: 'Created' };
    bridge.workspaceCreateProject.mockResolvedValue(ok({ ...detail, project: created }));
    projects([project, created]);
    store.openNewProject();
    await store.createProject({ project: { name: 'Created', repos: [{ id: 'repo', name: 'repo', path: '/repo' }], look: 'letters', hue: 'ocean' }, card: document.createElement('section') });
    await store.selectProject('1'); store.dialogClosed();
    expect(store.projectCreated()).toBeNull();
    expect(store.dialogOpen()).toBe(false);
  });

  it('shows the part of the list that a new project is in', async () => {
    const { store, bridge, start, projects } = setup(); await start();
    const created = { ...project, id: 77, name: 'Newest project' };
    bridge.workspaceCreateProject.mockResolvedValue(ok({ ...detail, project: created }));
    projects([...Array.from({ length: 50 }, (_, index) => ({ ...project, id: index + 1 })), created]);
    await store.createProject({ project: { name: 'Newest project', repos: [{ id: 'repo', name: 'repo', path: '/repo' }], look: 'letters', hue: 'ocean' }, card: document.createElement('section') });
    expect(bridge.workspaceProjects).toHaveBeenLastCalledWith('scope', { limit: 50, project: 77 });
    expect([store.projects().length, store.selectedProject()?.id]).toEqual([1, 77]);
  });

  it('rotates folder-provider identity on backend replacement and rejects a retained old provider', async () => {
    const { store, bridge, emit, start } = setup(); await start();
    const previous = store.folderProvider();
    emit({ revision: 2, scope: { id: 'other', environment: { kind: 'local' } } });
    TestBed.tick(); await settle();
    expect(store.folderProvider()).not.toBe(previous);
    expect(await previous('/code/', new AbortController().signal)).toEqual([]);
    expect(bridge.workspaceFolders).not.toHaveBeenCalled();
  });

  it('debounces folder queries, rejects stale results and keeps read errors local to the picker', async () => {
    vi.useFakeTimers();
    const { store, bridge, start } = setup(); await start();
    const old = new AbortController();
    const stale = store.listFolders('/old', old.signal); old.abort();
    await stale;
    expect(bridge.workspaceFolders).not.toHaveBeenCalled();
    const current = store.listFolders('/code', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(140); await current;
    expect(bridge.workspaceFolders).toHaveBeenCalledWith('scope', { query: '/code', limit: 50 });
    bridge.workspaceFolders.mockResolvedValueOnce({ ok: false, error: { code: 'http', status: 400, message: 'Folder unavailable.' } });
    const failed = store.listFolders('/unavailable', new AbortController().signal);
    const assertion = expect(failed).rejects.toThrow('Folder unavailable.');
    await vi.advanceTimersByTimeAsync(140); await assertion;
    expect(store.error()).toBeNull();
  });

  it('keeps the project opener on cancellation and never schedules a new task', async () => {
    const { store, bridge, start } = setup(); await start();
    const origin = document.createElement('button');
    store.openNewProject(origin); store.closeDialog(); await store.dialogClosed();
    expect(store.dialogFrom()).toBe(origin);
    expect(bridge.workspaceProject).not.toHaveBeenCalled(); expect(store.dialogOpen()).toBe(false);
  });
});

describe('closing and archiving', () => {
  it('keeps a temporary task open without changing the selected session', async () => {
    const { store, bridge, engine, start } = setup();
    engine.tasks = [{ ...task, temporary: true }]; await start();
    store.selectSession({ taskId: '3', sessionId: '5' });
    expect([store.selectedTask()?.temporary, store.tasks()[0]?.temporary]).toEqual([true, true]);
    await store.keepTaskOpen(); await store.keepTaskOpen();
    expect(bridge.workspaceKeepTaskOpen).toHaveBeenCalledExactlyOnceWith('scope', 3);
    expect([store.selectedTask()?.temporary, store.selectedSession()?.id]).toEqual([undefined, 5]);
  });

  it('closes a task at once, offers to undo it, and never undoes it on another engine', async () => {
    const { store, bridge, start, emit } = setup(); await start();
    store.selectSession({ taskId: '3', sessionId: '5' });
    await store.closeTask();
    expect([store.closeUndo()?.task.id, store.selected(), store.tasks()]).toEqual([3, null, []]);
    await store.undoClose();
    expect(bridge.workspaceReopenTask).toHaveBeenCalledExactlyOnceWith('scope', 3);
    expect([store.closeUndo(), store.tasks().map(row => row.id)]).toEqual([null, ['3']]);
    store.selectSession({ taskId: '3', sessionId: '5' }); await store.closeTask();
    emit({ revision: 2, scope: { id: 'other', environment: local } }); TestBed.tick(); await settle();
    await store.undoClose();
    expect(bridge.workspaceReopenTask).toHaveBeenCalledTimes(1);
  });

  it('deletes what was never used, and selects its neighbour', async () => {
    const { store, bridge, engine, start, followed } = setup();
    engine.sessions = [{ ...session, canDelete: true }, workspaceSession(6, 3)];
    await start(); store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    bridge.workspaceDeleteSession.mockResolvedValueOnce(refused('This session has started. Archive it instead.'));
    await store.deleteSession({ taskId: '3', session: { id: '5', status: 'queued' } });
    expect([store.error(), rowsOf(store)]).toEqual(['This session has started. Archive it instead.', ['5', '6']]);
    await store.deleteSession({ taskId: '3', session: { id: '5', status: 'queued' } });
    expect([rowsOf(store), store.selected()?.sessionId, store.sessionArchiveUndo()]).toEqual([['6'], 6, null]);
    await store.deleteSession({ taskId: '3', session: { id: '6', status: 'done' } });
    expect(bridge.workspaceDeleteSession).toHaveBeenCalledTimes(2);
    expect(bridge.workspaceArchiveSession).not.toHaveBeenCalled();
  });

  it('archives a conversation, selects the next one and brings it back with Undo', async () => {
    const { store, bridge, engine, start, followed } = setup();
    engine.sessions = [session, workspaceSession(6, 3), workspaceSession(7, 3, { status: 'running' })];
    await start(); store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    await store.archiveSession({ taskId: '3', session: { id: '5', status: 'done' } });
    expect(bridge.workspaceArchiveSession).toHaveBeenLastCalledWith('scope', { taskId: 3, sessionId: 5, confirmStop: false, includeChildren: true });
    expect([rowsOf(store), store.selected()?.sessionId, store.sessionArchiveUndo()?.session.id]).toEqual([['6', '7'], 6, 5]);
    expect(store.tasks()[0]?.archive?.sessions.map(row => row.id)).toEqual(['5']);
    await store.undoSessionArchive();
    expect(bridge.workspaceRestoreSession).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 3, sessionId: 5 });
    expect([rowsOf(store), store.sessionArchiveUndo()]).toEqual([['5', '6', '7'], null]);
    bridge.workspaceArchiveSession.mockResolvedValueOnce(refused('It has begun to work.'));
    await store.archiveSession({ taskId: '3', session: { id: '7', status: 'running' } });
    expect(bridge.workspaceArchiveSession).toHaveBeenLastCalledWith('scope', { taskId: 3, sessionId: 7, confirmStop: true, includeChildren: true });
    expect([store.error(), rowsOf(store)]).toEqual(['It has begun to work.', ['5', '6', '7']]);
  });

  it('archives a parent together with its children and the agents that a person agreed to stop', async () => {
    const { store, bridge, engine, start } = setup();
    engine.sessions = [{ ...session, activeChildAgents: [6] }, workspaceSession(6, 3, { status: 'running', parentSessionId: 5 }), workspaceSession(7, 3)];
    await start(); store.selectSession({ taskId: '3', sessionId: '6' });
    await store.archiveSession({ taskId: '3', session: store.tasks()[0]!.sessions.find(row => row.id === '5')! });
    expect(bridge.workspaceArchiveSession).toHaveBeenCalledWith('scope', { taskId: 3, sessionId: 5, includeChildren: true, confirmStop: true, stopAgents: [6] });
    expect([rowsOf(store), store.selected()?.sessionId]).toEqual([['7'], 7]);
  });

  it('reads the archive when it is opened, and offers none where there is none', async () => {
    const { store, bridge, engine, start } = setup();
    await start();
    expect(store.tasks()[0]?.archive).toBeUndefined();
    engine.sessions = [session, workspaceSession(8, 3, { status: 'archived', archivedAt: 'before' })];
    await store.refresh();
    expect(store.tasks()[0]?.archive).toMatchObject({ loaded: false, sessions: [] });
    await store.loadArchivedSessions({ taskId: '3' });
    expect(bridge.workspaceSessions).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 3, view: 'archived', limit: 20 });
    store.selectSession({ taskId: '3', sessionId: '8' });
    expect(store.selectedSession()?.status).toBe('archived');
    await store.restoreSession({ taskId: '3', session: { id: '8' } });
    expect([store.selected()?.sessionId, rowsOf(store), store.tasks()[0]?.archive]).toEqual([8, ['5', '8'], undefined]);
  });

  it('moves a conversation under another one, and does not guess when it cannot know', async () => {
    const { store, bridge, engine, start } = setup();
    engine.sessions = [session, workspaceSession(6, 3)];
    await start(); store.selectSession({ taskId: '3', sessionId: '5' });
    await store.moveSession({ taskId: '3', sessionId: '5', parentSessionId: '6' });
    expect(bridge.workspaceMoveSession).toHaveBeenLastCalledWith('scope', { taskId: 3, sessionId: 5, parentSessionId: 6 });
    expect([store.selected()?.sessionId, store.tasks()[0]?.sessions.find(row => row.id === '5')?.parentId]).toEqual([5, '6']);
    bridge.workspaceMoveSession.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: 'Unknown' } });
    await store.moveSession({ taskId: '3', sessionId: '5', parentSessionId: null });
    await store.moveSession({ taskId: '3', sessionId: '5', parentSessionId: null });
    expect(bridge.workspaceMoveSession).toHaveBeenCalledTimes(2);
    expect(store.tasks()[0]?.sessions.find(row => row.id === '5')?.parentId).toBe('6');
    expect(store.error()).toContain('could not be confirmed');
  });

  it('rejects late replies and clears Undo when the backend scope changes', async () => {
    const {store,bridge,start,emit} = setup(); await start();
    let complete!: (value: BackendResult<{readonly accepted:true}>)=>void;
    bridge.workspaceArchiveSession.mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}));
    const pending=store.archiveSession({taskId:'3',session:{id:'5',status:'queued'}});
    emit({revision:2,scope:null}); TestBed.tick(); complete(ok({accepted:true})); await pending;
    expect(store.sessionArchiveUndo()).toBeNull(); expect(store.tasks()).toHaveLength(1); expect(store.offline()).toBe(true);
    await store.undoSessionArchive(); expect(bridge.workspaceRestoreSession).not.toHaveBeenCalled();
  });
});

describe('while the machine cannot be reached', () => {
  it('retains the page when disconnect and reconnect arrive before the next render', async () => {
    const { store, bridge, engine, emit, start, followed } = setup();
    await start(); store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    const slow = deferred<void>();
    bridge.workspaceTasks.mockImplementationOnce(async (_scope, query) => { await slow.promise; return engine.readTasks(query); });
    emit({ revision: 2, scope: null });
    emit({ revision: 3, scope: { id: 'back', environment: local } });
    TestBed.tick();
    expect([store.loading(), store.offline(), store.tasks()[0]?.id, store.selectedSession()?.id]).toEqual([true, true, '3', 5]);
    slow.resolve(); await start(); await followed();
    expect(store.selected()).toEqual({ scopeId: 'back', taskId: 3, sessionId: 5 });
    expect([store.loading(), store.offline(), bridge.environmentStatus.mock.calls.length]).toEqual([false, false, 1]);
  });

  it('pauses a failed opening while hidden, bounds retries and leaves manual refresh available', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { bridge, store, start, engine } = setup();
    bridge.workspaceTasks.mockResolvedValue({ ok: false, error: { code: 'timeout', message: 'Timed out' } });
    await start();
    hidden.mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange')); TestBed.tick();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false); document.dispatchEvent(new Event('visibilitychange')); TestBed.tick();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(3);
    expect([store.loading(), store.canRead(), store.error()]).toEqual([false, true, 'Timed out']);
    bridge.workspaceTasks.mockImplementation(async (_scope, query) => engine.readTasks(query));
    await store.refresh(); TestBed.tick(); await vi.advanceTimersByTimeAsync(100);
    expect([store.restoring(), store.error(), store.tasks().length, engine.followers]).toEqual([false, null, 1, 1]);
  });

  it('cancels a pending retry on disconnect and on disposal', async () => {
    vi.useFakeTimers();
    const { bridge, store, start, emit } = setup();
    bridge.workspaceProjects.mockRejectedValue(new Error('Interrupted'));
    await start();
    emit({ revision: 2, scope: null }); TestBed.tick();
    await vi.advanceTimersByTimeAsync(10_000);
    expect([store.loading(), bridge.workspaceProjects.mock.calls.length]).toEqual([false, 1]);
    emit({ revision: 3, scope: { id: 'back', environment: local } }); TestBed.tick(); await start();
    TestBed.resetTestingModule();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bridge.workspaceProjects).toHaveBeenCalledTimes(2);
  });

  it('keeps the last page browsable and never starts a loading state for an offline read', async () => {
    const { store, bridge, emit, projects, engine, start } = setup();
    projects([project, { ...project, id: 2 }]);
    engine.tasks = [task, workspaceTask(7, { projectId: 2 })];
    engine.sessions = [session, workspaceSession(9, 7)];
    await start();
    emit({ revision: 2, scope: null }); TestBed.tick();
    await store.refresh();
    expect(store.loading()).toBe(false);
    await store.showClosed(); await store.loadTasks();
    expect([store.loading(), store.closed(), store.tasks().length]).toEqual([false, false, 2]);
    await store.selectProject('2'); await store.selectProject('all');
    expect([rowsOf(store), rowsOf(store, '7')]).toEqual([['5'], ['9']]);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(1);
    expect(bridge.workspaceProjects).toHaveBeenCalledTimes(1);
  });

  it('finishes reconnecting on the project picked while the old page was still loading', async () => {
    const { store, bridge, emit, projects, engine, start, followed } = setup();
    projects([project, { ...project, id: 2 }]);
    engine.tasks = [task, workspaceTask(7, { projectId: 2 })];
    engine.sessions = [session, workspaceSession(9, 7)];
    await start(); await store.selectProject('1');
    store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    emit({ revision: 2, scope: null }); TestBed.tick();
    const slow = deferred<void>();
    bridge.workspaceTasks.mockImplementationOnce(async (_scope, query) => { await slow.promise; return engine.readTasks(query); });
    emit({ revision: 3, scope: { id: 'back', environment: local } }); TestBed.tick();
    expect(store.loading()).toBe(true);
    await store.selectProject('2');
    expect([store.loading(), store.restoring(), store.offline(), store.asOf()]).toEqual([false, false, false, null]);
    await followed();
    slow.resolve(); await settle();
    engine.patchTask(7, { name: 'After reconnect' });
    expect([store.activeProject(), store.tasks().map(row => row.title), rowsOf(store, '7')]).toEqual(['2', ['After reconnect'], ['9']]);
    expect(bridge.workspaceEvents.mock.lastCall?.[0]).toBe('back');
  });

  it('ignores a superseded recovery and retries a transient failure without losing the cached selection', async () => {
    const { store, bridge, emit, engine, start, followed } = setup();
    await start(); store.selectSession({ taskId: '3', sessionId: '5' }); await followed();
    vi.useFakeTimers();
    emit({ revision: 2, scope: null }); TestBed.tick();
    const old = deferred<Awaited<ReturnType<BackendApi['workspaceTasks']>>>();
    bridge.workspaceTasks.mockReturnValueOnce(old.promise);
    emit({ revision: 3, scope: { id: 'brief', environment: local } }); TestBed.tick();
    emit({ revision: 4, scope: null }); TestBed.tick();
    bridge.workspaceTasks.mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Interrupted' } });
    emit({ revision: 5, scope: { id: 'back', environment: local } }); TestBed.tick(); await settle();
    expect([store.loading(), store.error(), store.selectedSession()?.id]).toEqual([false, 'Interrupted', 5]);
    old.resolve(refused('Obsolete')); await settle();
    engine.patchTask(3, { name: 'Changed while away' });
    await vi.advanceTimersByTimeAsync(10_000); TestBed.tick(); await vi.advanceTimersByTimeAsync(100);
    expect(store.selected()).toEqual({ scopeId: 'back', taskId: 3, sessionId: 5 });
    expect([store.loading(), store.restoring(), store.error(), store.tasks()[0]?.title, engine.followers]).toEqual([false, false, null, 'Changed while away', 1]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bridge.workspaceTasks).toHaveBeenCalledTimes(4);
  });

  it.each([false, true])('keeps an interrupted create request ID after another draft opens (recovered: %s)', async recovered => {
    const { store, bridge, start, emit } = setup(); await start(); await store.openNewTask();
    let finish!: (value: BackendResult<WorkspaceTask>) => void;
    bridge.workspaceCreateTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const creating = store.createTask({ title: 'Original', repo: '2', branch: 'original', existing: false, workspace: 'auto', base: 'main' });
    const requestId = bridge.workspaceCreateTask.mock.calls[0]![1].requestId;
    emit({ revision: 2, scope: null }); TestBed.tick();
    await store.openNewTask();
    await store.createTask({ title: 'Later offline task', repo: '2', branch: 'later', existing: false, workspace: 'auto', base: 'main' });
    if (recovered) {
      emit({ revision: 3, scope: { id: 'recovered', environment: { kind: 'local' } } }); TestBed.tick();
      for (let i = 0; i < 150; i++) await Promise.resolve(); TestBed.tick();
      expect(store.mutationUncertain()).toBe(false);
    }
    finish({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } }); await creating;
    expect(store.waitingTasks().find(item => item.draft.title === 'Original')).toMatchObject({ id: requestId, status: 'unknown' });
  });

  it('does not put a late task result in a different machine’s outbox', async () => {
    const { store, bridge, start, emit } = setup(); await start(); await store.openNewTask();
    let finish!: (value: BackendResult<WorkspaceTask>) => void;
    bridge.workspaceCreateTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const creating = store.createTask({ title: 'Original', repo: '2', branch: 'original', existing: false, workspace: 'auto', base: 'main' });
    emit({ revision: 2, scope: null }); TestBed.tick();
    store.connect({ id: 'other', name: 'Other server', kind: 'ssh', conn: 'idle' }, true); TestBed.tick();
    finish({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } }); await creating;
    expect(store.waitingTasks()).toEqual([]);
  });

  it('returns a cancelled edit to the queue and opens a clean task form after recovery', async () => {
    const { store, start, emit } = setup(); await start(); await store.openNewTask();
    emit({ revision: 2, scope: null }); TestBed.tick();
    await store.createTask({ title: 'Queued original', repo: '2', branch: 'queued', existing: false, workspace: 'auto', base: 'main' });
    const id = store.waitingTasks()[0]!.id;
    store.editWaitingTask(id); store.closeDialog();
    expect(store.waitingTasks()[0]).toMatchObject({ id, status: 'waiting', draft: { title: 'Queued original' } });
    expect(store.editingTask()).toBeNull();
    emit({ revision: 3, scope: { id: 'recovered', environment: { kind: 'local' } } }); TestBed.tick();
    for (let i = 0; i < 150; i++) await Promise.resolve(); TestBed.tick();
    await store.openNewTask();
    expect(store.dialogOpen()).toBe(true); expect(store.editingTask()).toBeNull();
  });

  it('retains loaded selection and dialog draft through loss, then reconciles resources before rebinding', async () => {
    const { store, bridge, start, emit } = setup(); await start();
    store.selectSession({ taskId: '3', sessionId: '5' });
    await store.openNewTask(); const dialog = store.dialogKey();
    emit({ revision: 2, scope: null }); TestBed.tick(); await settle();
    expect(store.offline()).toBe(true); expect(store.tasks()).toHaveLength(1);
    expect(store.selected()).toEqual({ scopeId: 'scope', taskId: 3, sessionId: 5 });
    expect(store.dialogOpen()).toBe(true); expect(store.dialogKey()).toBe(dialog);
    await store.deleteProject(); expect(bridge.workspaceDeleteProject).not.toHaveBeenCalled();
    emit({ revision: 3, scope: { id: 'recovered', environment: { kind: 'local' } } }); TestBed.tick();
    for (let i = 0; i < 80; i++) await Promise.resolve(); TestBed.tick();
    expect(store.selected()).toEqual({ scopeId: 'recovered', taskId: 3, sessionId: 5 });
    expect(store.dialogKey()).toBe(dialog); expect(bridge.workspaceCreateTask).not.toHaveBeenCalled();
  });

  it('queues cached task drafts once and allows removal before reconnection', async () => {
    const { store, bridge, start, emit } = setup(); await start(); await store.openNewTask();
    emit({ revision: 2, scope: null }); TestBed.tick();
    await store.createTask({ title: 'Wait here', repo: '2', branch: 'wait-here', existing: false, workspace: 'auto', base: 'main' });
    expect(store.waitingTasks()).toHaveLength(1); expect(bridge.workspaceCreateTask).not.toHaveBeenCalled();
    store.removeWaitingTask(store.waitingTasks()[0]!.id);
    emit({ revision: 3, scope: { id: 'recovered', environment: { kind: 'local' } } }); TestBed.tick(); await settle();
    expect(bridge.workspaceCreateTask).not.toHaveBeenCalled();
  });
});
