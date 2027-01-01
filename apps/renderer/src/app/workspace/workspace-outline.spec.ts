import type { BackendResult, WorkspaceTask, WorkspaceTaskPage } from '@elevenex/shared';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceRowsFixture } from '../../../preview/workspace-rows-fixture';
import { taskPage, workspaceChange, workspaceSession, workspaceTask } from '../testing/samples';
import { WorkspaceOutline } from './workspace-outline';

const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const all = { projectId: null, state: 'active' } as const;
const yes = () => true;
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function settle(): Promise<void> { for (let index = 0; index < 20; index++) await Promise.resolve(); }

/** On an engine in memory. `follow` applies what it pushes. */
function setup(tasks: readonly WorkspaceTask[] = [workspaceTask(1, { position: 1 }), workspaceTask(2, { position: 2 })]) {
  const engine = new WorkspaceRowsFixture();
  engine.tasks = tasks;
  engine.sessions = [workspaceSession(10, 1), workspaceSession(11, 1), workspaceSession(20, 2)];
  const api = {
    workspaceTasks: vi.fn(async (_scope: string, query: Parameters<WorkspaceRowsFixture['readTasks']>[0]) => engine.readTasks(query)),
    workspaceSessions: vi.fn(async (_scope: string, query: Parameters<WorkspaceRowsFixture['readSessions']>[0]) => engine.readSessions(query)),
  };
  const outline = new WorkspaceOutline(api);
  outline.clear('scope');
  const follow = () => engine.follow({ after: engine.at() }, event => { if (event.type === 'change') outline.apply(event.change); });
  const rows = (task = 1) => outline.conversations().get(task)?.rows.map(row => row.id);
  return { engine, api, outline, follow, rows };
}

describe('the outline of tasks and conversations', () => {
  it('keeps the same objects for what has not changed, so that nothing is shown anew', async () => {
    const { outline, api, engine } = setup();
    await outline.show(all, yes);
    const tasks = outline.tasks(), conversations = outline.conversations(), known = conversations.get(1);
    engine.readTasks = (read => query => structuredClone(read.call(engine, query)))(engine.readTasks);
    await outline.show(all, yes);
    expect(outline.tasks()).toBe(tasks);
    expect(outline.conversations()).toBe(conversations);
    expect(outline.conversations().get(1)).toBe(known);
    outline.apply(workspaceChange({ tasks: [{ ...tasks[0]! }], sessions: [{ ...known!.rows[0]! }] }));
    expect([outline.tasks()[0] === tasks[0], outline.conversations().get(1) === known]).toEqual([true, true]);
    expect(api.workspaceTasks).toHaveBeenCalledTimes(2);
  });

  it('puts tasks where they belong, and lets go of those that leave the list', async () => {
    const { outline, engine, follow, rows } = setup();
    await outline.show({ projectId: 1, state: 'active' }, yes); follow();
    engine.tasks = [...engine.tasks, workspaceTask(3, { position: -1 })];
    engine.patchTask(1, { position: 9 });
    expect(outline.tasks().map(task => task.id)).toEqual([3, 2, 1]);
    engine.patchTask(2, { state: 'finished', archivedAt: 'now' }); engine.patchTask(3, { projectId: 7 });
    expect(outline.tasks().map(task => task.id)).toEqual([1]);
    // One that comes back brings its conversations with it.
    engine.patchTask(2, { state: 'ready', archivedAt: null }); await settle();
    expect([outline.tasks().map(task => task.id), rows(2)]).toEqual([[2, 1], [20]]);
  });

  it('does not add tasks that belong before or after the page', async () => {
    const { outline, api } = setup();
    api.workspaceTasks.mockResolvedValueOnce(ok(taskPage([[workspaceTask(5, { position: 5 }), []], [workspaceTask(6, { position: 6 }), []]], { earlier: true, nextCursor: 'more' })));
    await outline.show(all, yes);
    outline.apply(workspaceChange({ tasks: [workspaceTask(1, { position: 1 }), workspaceTask(9, { position: 9 }), workspaceTask(7, { position: 5.5 })] }));
    expect(outline.tasks().map(task => task.id)).toEqual([5, 7, 6]);
  });

  it('lets a change win over the answer that it overtook', async () => {
    const { outline, api, engine, rows } = setup();
    await outline.show(all, yes);
    const answer = deferred<BackendResult<WorkspaceTaskPage>>();
    api.workspaceTasks.mockReturnValueOnce(answer.promise);
    const reading = outline.show(all, yes), old = engine.readTasks(all);
    outline.apply(workspaceChange({ tasks: [workspaceTask(1, { position: 1, name: 'Renamed' })], sessions: [workspaceSession(12, 1)], gone: [10] }));
    answer.resolve(old); await reading;
    expect([outline.task(1)?.name, rows()]).toEqual(['Renamed', [11, 12]]);
    const change = deferred<BackendResult<WorkspaceTask>>();
    const renaming = outline.during(() => change.promise, task => outline.putTask(task));
    outline.apply(workspaceChange({ tasks: [workspaceTask(1, { position: 1, name: 'Again' })] }));
    change.resolve(ok(workspaceTask(1, { position: 1, name: 'Mine' }))); await renaming;
    expect(outline.task(1)?.name).toBe('Again');
  });

  it('shows the page that was asked for last, and nothing of the engine before', async () => {
    const { outline, api, engine } = setup();
    const slow = deferred<void>();
    api.workspaceTasks.mockImplementationOnce(async (_scope, query) => { await slow.promise; return engine.readTasks(query); });
    const first = outline.show(all, yes);
    await outline.show({ projectId: 7, state: 'active' }, yes);
    slow.resolve();
    expect([await first, outline.tasks()]).toEqual([null, []]);
    const answer = deferred<BackendResult<WorkspaceTask>>();
    const late = outline.during(() => answer.promise, task => outline.putTask(task));
    outline.clear('other');
    answer.resolve(ok(workspaceTask(1))); await late;
    expect(outline.tasks()).toEqual([]);
  });

  it('discards buffered changes with their superseded page and ignores writes from a previous connection', async () => {
    const { outline, engine, api } = setup();
    await outline.show(all, yes);
    const held = deferred<BackendResult<WorkspaceTaskPage>>();
    api.workspaceTasks.mockReturnValueOnce(held.promise);
    const old = outline.show(all, yes);
    outline.apply(workspaceChange({ tasks: [workspaceTask(1, { name: 'Intermediate' })] }));
    engine.patchTask(1, { name: 'Latest' });
    await outline.show(all, yes);
    held.resolve(ok(taskPage([])));
    expect(await old).toBeNull();
    expect(outline.task(1)?.name).toBe('Latest');

    const mutation = deferred<BackendResult<WorkspaceTask>>();
    const writing = outline.during(() => mutation.promise, task => outline.putTask(task));
    outline.rebind('back');
    await outline.show(all, yes);
    mutation.resolve(ok(workspaceTask(1, { name: 'Old reply' }))); await writing;
    expect(outline.task(1)?.name).toBe('Latest');
  });

  it('keeps session paging usable after a failed task refresh and an interrupted read', async () => {
    const { outline, engine, api } = setup();
    engine.sessions = Array.from({ length: 60 }, (_, i) => workspaceSession(i + 1, 1));
    await outline.show(all, yes);
    const slow = deferred<void>();
    api.workspaceSessions.mockImplementationOnce(async (_scope, query) => { await slow.promise; return engine.readSessions(query); });
    const older = outline.loadOlder(1, 20);
    api.workspaceTasks.mockResolvedValueOnce({ ok: false, error: { code: 'timeout', message: 'Interrupted' } });
    await outline.show(all, yes);
    slow.resolve(); expect(await older).toHaveLength(20);

    const stale = deferred<void>();
    api.workspaceSessions.mockImplementationOnce(async (_scope, query) => { await stale.promise; return engine.readSessions(query); });
    const paging = outline.loadOlder(1, 20);
    outline.rebind('');
    expect(outline.conversations().get(1)?.older.loading).toBe(false);
    expect(await outline.loadOlder(1, 20)).toEqual([]);
    expect(api.workspaceSessions).toHaveBeenCalledTimes(2);
    outline.rebind('back');
    await outline.show(all, yes); await settle();
    stale.resolve(); expect(await paging).toEqual([]);
    expect(await outline.loadOlder(1, 20)).toHaveLength(20);
  });

  it('moves conversations between the open ones and the archive', async () => {
    const { outline, engine, follow, rows, api } = setup();
    await outline.show(all, yes); follow();
    const archive = () => { const archive = outline.conversations().get(1)!.archive; return [archive.exists, archive.rows.map(row => row.id)]; };
    expect(archive()).toEqual([false, []]);
    engine.patchSession(10, { status: 'archived', archivedAt: '2' });
    expect([rows(), archive()]).toEqual([[11], [true, [10]]]);
    await outline.loadArchive(1);
    engine.patchSession(10, { status: 'done', archivedAt: undefined });
    expect([rows(), archive()]).toEqual([[10, 11], [false, []]]);
    engine.sessions = engine.sessions.filter(row => row.id !== 11);
    expect([rows(), outline.session(1, 11)]).toEqual([[10], null]);
    expect(api.workspaceSessions).toHaveBeenCalledTimes(1);
  });

  it('reads on in each list from where it is, once at a time, and says why it could not', async () => {
    const { outline, engine, api, rows } = setup();
    engine.sessions = [...Array.from({ length: 50 }, (_, index) => workspaceSession(100 + index, 1)), workspaceSession(500, 1, { parentSessionId: 149 })];
    await outline.show(all, yes);
    expect(rows()).toHaveLength(20);
    const older = await Promise.all([outline.loadOlder(1, 20), outline.loadOlder(1, 20)]);
    expect([older[0]!.length, older[1]!.length, rows()?.[0]]).toEqual([20, 0, 110]);
    api.workspaceSessions.mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Offline' } });
    await outline.loadChildren(1, 149);
    expect(outline.conversations().get(1)?.children.get(149)).toMatchObject({ error: 'Offline', loading: false, loaded: false });
    await outline.loadChildren(1, 149);
    expect(outline.conversations().get(1)?.children.get(149)).toMatchObject({ error: null, loaded: true });
    expect(outline.session(1, 500)?.parentSessionId).toBe(149);
    // Reading the page again keeps what somebody had opened.
    await outline.show(all, yes); await settle();
    expect([rows()?.length, outline.session(1, 500)?.id]).toEqual([41, 500]);
  });

  it('keeps lists that somebody opened while they are read again', async () => {
    const { outline, engine, api, rows } = setup([workspaceTask(1)]);
    const root = (id: number) => workspaceSession(id, 1), child = (id: number) => workspaceSession(id, 1, { parentSessionId: 149 });
    const range = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index);
    const old = (id: number) => workspaceSession(id, 1, { status: 'archived', archivedAt: `2026-01-${id}` });
    engine.sessions = [...range(100, 50).map(root), ...range(200, 45).map(child), ...range(10, 25).map(old)];
    await outline.show(all, yes);
    await outline.loadOlder(1, 20); await outline.loadChildren(1, 149); await outline.loadChildren(1, 149); await outline.loadArchive(1);
    const seen = rows(), archive = () => outline.conversations().get(1)?.archive.rows.map(row => row.id);
    expect([seen, archive()]).toEqual([[...range(110, 40), ...range(205, 40)], range(15, 20)]);

    // Nobody heard of these.
    engine.sessions = engine.sessions.filter(row => ![115, 210, 20].includes(row.id));
    const answers = deferred<void>(), read = api.workspaceSessions.getMockImplementation()!;
    api.workspaceSessions.mockClear().mockImplementation(async (...args) => { await answers.promise; return read(...args); });
    await outline.show(all, yes);
    expect([rows(), archive()]).toEqual([seen, range(15, 20)]);
    answers.resolve(); await settle();
    expect([rows(), archive()]).toEqual([[...range(109, 41), ...range(204, 41)].filter(id => id !== 115 && id !== 210), range(14, 21).filter(id => id !== 20)]);
    expect(api.workspaceSessions).toHaveBeenCalledTimes(3);

    api.workspaceSessions.mockResolvedValue({ ok: false, error: { code: 'transport', message: 'Offline' } });
    await outline.show(all, yes); await settle();
    expect([rows()?.length, outline.conversations().get(1)?.children.get(149)]).toMatchObject([80, { loaded: false, error: 'Offline' }]);
  });

  it('finds one conversation that is not listed', async () => {
    const { outline, engine, api } = setup();
    engine.sessions = Array.from({ length: 50 }, (_, index) => workspaceSession(100 + index, 1));
    await outline.show(all, yes);
    expect(await outline.include(1, 101)).toBe(true);
    expect(api.workspaceTasks).toHaveBeenLastCalledWith('scope', { ...all, task: 1, limit: 1, session: 101 });
    expect(await outline.include(1, 999)).toBe(false);
  });
});
