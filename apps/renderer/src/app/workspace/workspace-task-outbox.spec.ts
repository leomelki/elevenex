import type { BackendResult, WorkspaceProjectDetail, WorkspaceTask } from '@elevenex/shared';
import { WorkspaceTaskOutbox } from './workspace-task-outbox';
import { workspaceTask } from '../testing/samples';
const task = workspaceTask(3, { repoId: 2, state: 'preparing' });
const detail: WorkspaceProjectDetail = { project: { id: 1, name: 'Project', agentInstructions: null }, repositories: { items: [{ id: 2, projectId: 1, name: 'repo', path: '/repo', defaultBase: 'main' }], nextCursor: null } };
const input = { id: 'stable-request', repoId: 2, projectId: 1, planned: false, draft: { title: 'task', repo: '2', branch: 'task', existing: false, workspace: 'auto', base: 'main' } };
const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
async function settle() { for (let i = 0; i < 100; i++) await Promise.resolve(); }
describe('Waiting task creation', () => {
  const api = () => ({
    workspaceProject: vi.fn(async () => ok(detail)), workspaceCreateTask: vi.fn(async (): Promise<BackendResult<WorkspaceTask>> => ok(task)),
    workspaceSetStage: vi.fn(async () => ok(task)), workspaceTaskRequest: vi.fn(async () => ok({ task: null })),
  });
  it('sends what waits one after the other', async () => {
    const bridge = api(), box = new WorkspaceTaskOutbox(bridge, () => true);
    for (let i = 0; i < 10; i++) box.enqueue({ ...input, id: `task-${i}` });
    box.connect('one'); await settle();
    expect(bridge.workspaceCreateTask).toHaveBeenCalledTimes(10); expect(box.items()).toEqual([]); box.dispose();
  });
  it('claims a request once, keeps its identity, and never retries a dispatched unknown create', async () => {
    const bridge = { ...api(), workspaceCreateTask: vi.fn(async (): Promise<BackendResult<WorkspaceTask>> => ({ ok: false, error: { code: 'outcome-unknown', message: 'Unconfirmed' } })) };
    const box = new WorkspaceTaskOutbox(bridge, () => true);
    expect(box.enqueue(input)).toBe(true); expect(box.enqueue(input)).toBe(false);
    box.connect('one'); box.connect('one'); await settle();
    expect(bridge.workspaceCreateTask).toHaveBeenCalledExactlyOnceWith('one', expect.objectContaining({ requestId: 'stable-request' }));
    box.connect(null); box.connect('two'); await settle();
    expect(bridge.workspaceCreateTask).toHaveBeenCalledTimes(1); expect(box.items()[0]?.status).toBe('unknown'); box.dispose();
  });
  it('reads the original project and respects cancellation while checking its repository', async () => {
    let resolve!: (value: BackendResult<WorkspaceProjectDetail>) => void;
    const bridge = { ...api(), workspaceProject: vi.fn(() => new Promise<BackendResult<WorkspaceProjectDetail>>(done => { resolve = done; })), };
    const box = new WorkspaceTaskOutbox(bridge, () => true);
    box.enqueue(input); box.connect('one'); box.remove(input.id); resolve(ok(detail)); await settle();
    expect(bridge.workspaceProject).toHaveBeenCalledExactlyOnceWith('one', 1); expect(bridge.workspaceCreateTask).not.toHaveBeenCalled(); box.dispose();
  });
  it('dispatches the saved edit when it changes during repository validation', async () => {
    let resolve!: (value: BackendResult<WorkspaceProjectDetail>) => void;
    const bridge = { ...api(), workspaceProject: vi.fn(() => new Promise<BackendResult<WorkspaceProjectDetail>>(done => { resolve = done; })), };
    const box = new WorkspaceTaskOutbox(bridge, () => true);
    box.enqueue(input); box.connect('one'); const original = box.take(input.id)!;
    box.enqueue({ ...original, draft: { ...original.draft, title: 'Edited', branch: 'edited' } });
    resolve(ok(detail)); await settle();
    expect(bridge.workspaceCreateTask).toHaveBeenCalledExactlyOnceWith('one', expect.objectContaining({ requestId: input.id, name: 'Edited', branchName: 'edited' })); box.dispose();
  });

});
