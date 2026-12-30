import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { gate, TerminalEngineFixture, terminalRow } from '../../../preview/terminal-engine-fixture';
import { BackendClientService, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { TaskTerminalStore } from './task-terminal.store';

function setup(...ids: number[]) {
  const engine = new TerminalEngineFixture(), scope = signal({ revision: 1, scope: { id: 'scope' } as { id: string } | null });
  for (const id of ids) engine.open(terminalRow(id));
  TestBed.configureTestingModule({ providers: [TaskTerminalStore, { provide: ELEVENEX_BRIDGE, useValue: engine }, { provide: BackendClientService, useValue: { state: scope } }] });
  const store = TestBed.inject(TaskTerminalStore);
  store.select({ scopeId: 'scope', taskId: 1 });
  return { engine, store, scope, ids: () => store.snapshot()?.terminals.map(row => row.id) };
}
/** Hold back the next answer of a request. */
function hold<K extends 'taskTerminalList' | 'taskTerminalClose' | 'taskTerminalCreate'>(engine: TerminalEngineFixture, name: K) {
  const original = engine[name], held = gate<void>();
  Object.assign(engine, { [name]: async (...args: [never, never]) => {
    Object.assign(engine, { [name]: original });
    const answer = await original(...args);
    await held.promise;
    return answer;
  } });
  return held;
}
const failure = { ok: false as const, error: { code: 'outcome-unknown' as const, message: 'lost' } };

describe('The terminals of a task', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('are read once for everybody who asks at the same time, and again if something changes meanwhile', async () => {
    const { engine, store, ids } = setup(1);
    const answer = hold(engine, 'taskTerminalList');
    const first = store.refresh(), second = store.refresh();
    expect(store.loading()).toBe(false);
    await Promise.resolve();
    expect(store.loading()).toBe(true);
    engine.open(terminalRow(2));
    const third = store.refresh();
    answer.resolve();
    expect(await Promise.all([first, second, third])).toEqual([true, true, true]);
    expect(engine.lists).toBe(2);
    expect(ids()).toEqual([1, 2]);
    expect(store.active()).toBe(1);
  });

  it('of a task that is left do not appear in the next one, and are there at once on the way back', async () => {
    const { engine, store, ids } = setup(1);
    engine.open(terminalRow(5, { taskId: 2 }));
    const answer = hold(engine, 'taskTerminalList'), late = store.refresh();
    await Promise.resolve();
    store.select({ scopeId: 'scope', taskId: 2 });
    await store.refresh();
    answer.resolve();
    expect(await late).toBe(false);
    expect(ids()).toEqual([5]);
    store.select({ scopeId: 'scope', taskId: 1 });
    expect(ids()).toBeUndefined();
    store.select({ scopeId: 'scope', taskId: 2 });
    expect(ids()).toEqual([5]);
    expect(store.active()).toBe(5);
    store.reset();
    store.select({ scopeId: 'scope', taskId: 2 });
    expect(ids()).toBeUndefined();
  });

  it('close at once, one by one, and come back if they did not', async () => {
    const { engine, store, ids } = setup(1, 2, 3);
    await store.refresh();
    store.active.set(2);
    const answer = hold(engine, 'taskTerminalClose'), closing = store.close(2);
    expect(ids()).toEqual([1, 3]);
    expect(store.active()).toBe(3);
    expect(store.busy()).toBe(false);
    void store.close(2);
    // A list from before does not bring it back.
    await store.refresh();
    expect(ids()).toEqual([1, 3]);
    await store.close(3);
    expect(store.active()).toBe(1);
    answer.resolve();
    await closing;
    expect(engine.closed.map(target => target.terminalId)).toEqual([2, 3]);
    Object.assign(engine, { taskTerminalClose: async () => failure });
    await store.close(1);
    expect(ids()).toEqual([1]);
    expect(store.error()).toContain('Nobody knows');
  });

  it('are opened once, and shown without another look', async () => {
    const { engine, store, ids } = setup(1);
    await store.refresh();
    const answer = hold(engine, 'taskTerminalCreate'), creating = store.create({ script: 'dev' });
    expect(store.busy()).toBe(true);
    expect(await store.create({})).toBe(false);
    answer.resolve();
    expect(await creating).toBe(true);
    expect(ids()).toEqual([1, 2]);
    expect(store.active()).toBe(2);
    expect(engine.created).toEqual([{ taskId: 1, script: 'dev' }]);
    expect(engine.lists).toBe(1);
    Object.assign(engine, { taskTerminalCreate: async () => failure });
    expect(await store.create({})).toBe(false);
    expect(store.error()).toContain('Nobody knows');
    expect(store.busy()).toBe(false);
  });

  it('say what went wrong until it works again', async () => {
    const { engine, store, scope } = setup(1);
    Object.assign(engine, { taskTerminalList: async () => { throw new Error('gone'); } });
    expect(await store.refresh()).toBe(false);
    expect(store.error()).toContain('could not be read');
    Reflect.deleteProperty(engine, 'taskTerminalList');
    Object.assign(engine, { taskTerminalList: new TerminalEngineFixture().taskTerminalList });
    expect(await store.refresh()).toBe(true);
    expect(store.error()).toBe('');
    scope.set({ revision: 2, scope: { id: 'other' } });
    expect(await store.refresh()).toBe(false);
    expect(await store.create({})).toBe(false);
  });

  it('act on the program that was seen', async () => {
    const { engine, store } = setup(1);
    await store.refresh();
    const row = store.current()!;
    expect(await store.act(row, { type: 'share', sessionId: 7, typing: true })).toBe(true);
    expect(engine.actions).toEqual([{ taskId: 1, terminalId: 1, generation: row.generation, type: 'share', sessionId: 7, typing: true }]);
    expect(store.current()!.agent).toMatchObject({ shared: true, keyboard: 'agent' });
    store.accept({ ...row, title: 'from its view' });
    expect(store.current()!.title).toBe('from its view');
    store.accept({ ...row, taskId: 2, title: 'of another task' });
    expect(store.current()!.title).toBe('from its view');
  });
});
