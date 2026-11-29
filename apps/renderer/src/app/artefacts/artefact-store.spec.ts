import { TestBed } from '@angular/core/testing';
import type { BackendResult, TaskArtefact, TaskArtefactView } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { ArtefactStore } from './artefact-store';

function artefact(taskId = 1, id = 'overview', revision = 3): TaskArtefact {
  return { taskId, id, revision, title: 'Overview', folder: ['Release'], entry: true, format: 'text',
    publishedAt: '2026-11-29T01:10:00.000Z', bytes: 4, parts: [], sessionId: 1 };
}
const documentFor = (row: TaskArtefact): BackendResult<TaskArtefactView> => ({
  ok: true, value: { artefact: row, payload: { kind: 'text', text: 'Test' } },
});
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };

describe('ArtefactStore', () => {
  afterEach(() => TestBed.resetTestingModule());
  function setup() {
    const bridge = {
      taskArtefactList: vi.fn(async (_scopeId: string, taskId: number) => ({ ok: true, value: { taskId, items: [artefact(taskId)], next: null } }) as const),
      taskArtefactOpen: vi.fn(async (_scopeId: string, address: { taskId: number; id: string; revision?: number }) =>
        documentFor(artefact(address.taskId, address.id, address.revision))),
      taskArtefactRelease: vi.fn(async () => undefined),
    };
    TestBed.configureTestingModule({ providers: [ArtefactStore, { provide: ELEVENEX_BRIDGE, useValue: bridge }] });
    return { store: TestBed.inject(ArtefactStore), bridge };
  }

  it('opens a pinned revision and reveals a part without replacing the same document lease', async () => {
    const { store, bridge } = setup();
    store.connect({ scopeId: 'engine', taskId: 1 }, true);
    store.select({ taskId: 1, id: 'overview', revision: 1, part: 'results' });
    await tick();
    expect(store.document()?.artefact.revision).toBe(1);
    store.select({ taskId: 1, id: 'overview', revision: 1, part: 'overview' });
    expect(bridge.taskArtefactOpen).toHaveBeenCalledOnce();
    store.connect({ scopeId: 'engine', taskId: 1 }, false);
    expect(bridge.taskArtefactRelease).toHaveBeenCalledOnce();
    expect(store.document()).toBeNull();
  });

  it('ignores a stale document when the selected task or connection changes', async () => {
    const { store, bridge } = setup();
    let finish!: (result: BackendResult<TaskArtefactView>) => void;
    bridge.taskArtefactOpen.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    store.connect({ scopeId: 'engine', taskId: 1 }, true);
    await tick();
    store.connect({ scopeId: 'next-engine', taskId: 2 }, true);
    await tick();
    finish(documentFor(artefact()));
    await tick();
    expect(store.document()?.artefact.taskId).toBe(2);
    expect(bridge.taskArtefactRelease).toHaveBeenCalledWith('engine', expect.any(String));
  });

  it('badges new publications while closed and reads the selected task when opened', async () => {
    const { store, bridge } = setup();
    store.connect({ scopeId: 'engine', taskId: 1 }, false);
    store.invalidate('engine', [{ taskId: 2, revision: 1 }, { taskId: 1, revision: 2 }]);
    expect(store.unread()).toBe(true);
    expect(bridge.taskArtefactList).not.toHaveBeenCalled();
    store.connect({ scopeId: 'engine', taskId: 1 }, true);
    await tick();
    expect(store.unread()).toBe(false);
    expect(store.document()?.artefact.taskId).toBe(1);
    expect(bridge.taskArtefactList).toHaveBeenCalledExactlyOnceWith('engine', 1, undefined);
  });
});
