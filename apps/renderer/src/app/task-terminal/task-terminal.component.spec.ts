import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { BackendResult, TaskTerminal, TaskTerminalList } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { TaskTerminalComponent } from './task-terminal.component';
import { WindowVisibilityService } from '../shell/window-visibility.service';

const terminal = (taskId: number, id = 1): TaskTerminal => ({
  id, taskId, title: 'zsh', cwd: '/task', branch: 'work', generation: 'generation',
  sequence: 0, alive: true, status: 'idle', command: '', exitCode: 0, port: null, canRerun: false,
});

async function settle(fixture: ComponentFixture<TaskTerminalComponent>): Promise<void> {
  for (let pass = 0; pass < 30; pass++) { await Promise.resolve(); fixture.detectChanges(); }
  await fixture.whenStable();
}

function setup(initial: readonly TaskTerminal[] = [], renderView = false) {
  const hidden = signal(false);
  const rows = new Map<number, readonly TaskTerminal[]>([[1, initial]]);
  const page = (taskId: number): BackendResult<TaskTerminalList> => ({
    ok: true, value: { taskId, terminals: rows.get(taskId) ?? [], scripts: [], limit: 16 },
  });
  const bridge = {
    taskTerminalList: vi.fn(async (_scope: string, taskId: number) => page(taskId)),
    taskTerminalCreate: vi.fn(async (_scope: string, input: { taskId: number }): Promise<BackendResult<TaskTerminal>> => {
      const row = terminal(input.taskId);
      rows.set(input.taskId, [row]);
      return { ok: true, value: row };
    }),
    taskTerminalClose: vi.fn(async (_scope: string, input: { taskId: number; terminalId: number }) => {
      rows.set(input.taskId, rows.get(input.taskId)?.filter(row => row.id !== input.terminalId) ?? []);
      return { ok: true, value: { closed: true } };
    }),
    taskTerminalRead: vi.fn(() => new Promise(() => {})),
  };
  TestBed.configureTestingModule({ providers: [
    { provide: WindowVisibilityService, useValue: { hidden } },
    { provide: BackendClientService, useValue: { state: signal({ revision: 1, scope: { id: 'scope' } }) } },
    { provide: ELEVENEX_BRIDGE, useValue: bridge },
  ] });
  // Exercise lifecycle ownership without xterm's browser-only layout adapter.
  if (!renderView) TestBed.overrideComponent(TaskTerminalComponent, { set: { template: '', imports: [] } });
  const fixture = TestBed.createComponent(TaskTerminalComponent);
  fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1 });
  const component = fixture.componentInstance;
  const lastClosed = vi.fn(); component.lastClosed.subscribe(lastClosed);
  return { fixture, component, bridge, rows, page, lastClosed, hidden };
}

describe('Task terminal panel lifecycle', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('opens the exact agent terminal and keeps selection independent of the first human tab', async () => {
    const runId = '79899b23-e16c-435d-9a57-22b0c5b407ce';
    const { fixture, component, bridge } = setup([terminal(1), { ...terminal(1, 2), generation: runId,
      agent: { runId, sessionId: 7, state: 'running', control: 'agent' } }]);
    fixture.componentRef.setInput('link', { scopeId: 'scope', taskId: 1, runId });
    fixture.componentRef.setInput('visible', true);
    await settle(fixture);
    expect(component.store.active()).toBe(2);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
  });

  it('does not create a replacement process for an expired link', async () => {
    const { fixture, component, bridge } = setup();
    fixture.componentRef.setInput('link', { scopeId: 'scope', taskId: 1, runId: 'expired' });
    fixture.componentRef.setInput('visible', true);
    await settle(fixture);
    expect(component.store.error()).toContain('no longer available');
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
  });

  it('selects an existing user terminal from the whole-lead list without starting another shell', async () => {
    const { fixture, component, bridge } = setup([terminal(1), terminal(1, 2)]);
    fixture.componentRef.setInput('link', { scopeId: 'scope', taskId: 1, terminalId: 2 });
    fixture.componentRef.setInput('visible', true);
    await settle(fixture);
    expect(component.store.active()).toBe(2);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
  });

  it('reveals one delayed, decorative skeleton across listing and creation, then shows a startup error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fixture, bridge, page } = setup([], true);
    const root = fixture.nativeElement as HTMLElement;
    let list!: (reply: BackendResult<TaskTerminalList>) => void;
    let create!: (reply: BackendResult<TaskTerminal>) => void;
    bridge.taskTerminalList.mockImplementationOnce(() => new Promise(resolve => { list = resolve; }));
    bridge.taskTerminalCreate.mockImplementationOnce(() => new Promise(resolve => { create = resolve; }));
    fixture.componentRef.setInput('visible', true);
    await settle(fixture);
    const status = root.querySelector('.live-content [role="status"]');
    expect(root.querySelector('.terminal > .content button')).toBeNull();
    vi.advanceTimersByTime(149);
    fixture.detectChanges();
    expect(status?.textContent).toBe('');
    expect(root.querySelector('.startup-skeleton')).toBeNull();

    vi.advanceTimersByTime(1);
    fixture.detectChanges();
    const skeleton = root.querySelector('.startup-skeleton');
    expect(skeleton?.getAttribute('aria-hidden')).toBe('true');
    expect(skeleton?.querySelector('button, input, textarea, [tabindex]')).toBeNull();
    expect(status?.textContent).toBe('Opening terminal…');
    list(page(1));
    await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 1 });
    expect(root.querySelector('.startup-skeleton')).toBe(skeleton);
    expect(root.querySelector<HTMLButtonElement>('[aria-label="New terminal (⌘T)"]')?.disabled).toBe(true);

    create({ ok: false, error: { code: 'transport', message: 'Shell unavailable' } });
    await settle(fixture);
    expect(root.querySelector('.startup-skeleton')).toBeNull();
    expect(status?.textContent).toBe('');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Shell unavailable');
    expect(root.querySelector<HTMLButtonElement>('[aria-label="New terminal (⌘T)"]')?.disabled).toBe(false);
  });

  it('starts one shell only when opened, reuses it on reopening and refresh, and creates after the last close', async () => {
    const { fixture, component, bridge, lastClosed } = setup();
    await settle(fixture);
    expect(bridge.taskTerminalList).not.toHaveBeenCalled();
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 1 });
    await component.store.refresh(); await settle(fixture);
    fixture.componentRef.setInput('visible', false); await settle(fixture);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledTimes(1);
    await component.close('1'); await settle(fixture);
    expect(lastClosed).toHaveBeenCalledTimes(1);
    expect(component.store.snapshot()?.terminals).toHaveLength(0);
    await component.store.refresh(); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('visible', false); await settle(fixture);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledTimes(2);
  });

  it('suspends legacy metadata polling when minimized and resumes without starting another shell', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fixture, bridge, rows, hidden } = setup([terminal(1)]);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    hidden.set(true); await settle(fixture);
    bridge.taskTerminalList.mockClear();
    rows.set(1, []);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bridge.taskTerminalList).not.toHaveBeenCalled();
    hidden.set(false); await settle(fixture);
    expect(bridge.taskTerminalList).toHaveBeenCalledTimes(1);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
  });

  it('waits for the first visible opening before reading or creating a terminal', async () => {
    const { fixture, bridge, hidden } = setup();
    hidden.set(true);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(bridge.taskTerminalList).not.toHaveBeenCalled();
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
    hidden.set(false); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 1 });
    hidden.set(true); await settle(fixture);
    hidden.set(false); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledTimes(1);
  });

  it('shows observed directories while keeping older engines compatible', async () => {
    const { fixture, component, rows } = setup([{ ...terminal(1), currentCwd: '/task/subfolder' }]);
    fixture.componentRef.setInput('visible', true);
    await settle(fixture);
    expect(component.tabs()[0]?.cwd).toBe('/task/subfolder');
    rows.set(1, [terminal(1)]);
    await component.store.refresh(); await settle(fixture);
    expect(component.tabs()[0]?.cwd).toBe('/task');
  });

  it('supplies browser feedback only to its owning terminal tab', async () => {
    const { fixture, component } = setup([
      { ...terminal(1), status: 'serving', port: 8080 }, terminal(1, 2),
    ]);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    const browser = { terminalId: 1, busy: false, error: '', url: 'http://127.0.0.1:24766/' };
    fixture.componentRef.setInput('browserState', browser); await settle(fixture);
    expect(component.tabs()[0]?.browser).toEqual(browser);
    expect(component.tabs()[1]?.browser).toBeUndefined();
    fixture.componentRef.setInput('browserState', null); await settle(fixture);
    expect(component.tabs().every(tab => !tab.browser)).toBe(true);
  });

  it('shows the observed service URL before opening and emits a separate scoped copy intent', async () => {
    const { fixture, component, rows } = setup([{ ...terminal(1), status: 'serving', port: 8080, protocol: 'https',
      services: [{ port: 8080, host: '::1', protocol: 'https', path: '/app/' }] }]);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(component.tabs()[0]?.url).toBe('https://[::1]:8080/app/');
    const open = vi.fn(), copy = vi.fn();
    component.browserRequested.subscribe(open); component.browserCopyRequested.subscribe(copy);
    component.openPort(8080, true);
    expect(copy).toHaveBeenCalledExactlyOnceWith({ scopeId: 'scope', taskId: 1, terminalId: 1, port: 8080 });
    expect(open).not.toHaveBeenCalled();
    fixture.componentRef.setInput('browserState', { terminalId: 1, port: 8080, busy: false, error: '', url: 'https://127.0.0.1:24567/app/' });
    await settle(fixture);
    rows.set(1, [{ ...terminal(1), status: 'serving', port: 9000 }]);
    await component.store.refresh(); await settle(fixture);
    expect(component.tabs()[0]?.browser).toBeUndefined();
    expect(component.tabs()[0]?.url).toBe('http://127.0.0.1:9000/');
  });

  it('updates activity titles and restores saved names without changing tab identity or selection', async () => {
    const row = terminal(1);
    const { fixture, component, rows } = setup([row]);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(component.tabs()[0]?.title).toBe('zsh');
    rows.set(1, [{ ...row, activityTitle: 'pnpm', command: 'pnpm test --token PRIVATE', status: 'running' }]);
    await component.store.refresh(); await settle(fixture);
    expect(component.tabs()[0]).toMatchObject({ id: '1', title: 'pnpm', tip: 'pnpm · zsh · running' });
    expect(component.tabs()[0]?.title).not.toContain('PRIVATE');
    expect(component.store.active()).toBe(1);
    rows.set(1, [{ ...row, activityTitle: 'node', status: 'serving', port: 3000 }]);
    await component.store.refresh(); await settle(fixture);
    expect(component.tabs()[0]?.title).toBe('node :3000');
    rows.set(1, [{ ...row, activityTitle: null, status: 'failed', command: 'pnpm test' }]);
    await component.store.refresh(); await settle(fixture);
    expect(component.tabs()[0]?.title).toBe('zsh');
    rows.set(1, [{ ...row, title: 'My server' }]);
    await component.store.refresh(); await settle(fixture);
    expect(component.tabs()[0]?.title).toBe('My server');
  });

  it('checks the backend before starting from an empty cached task', async () => {
    const { fixture, bridge, rows } = setup();
    fixture.componentRef.setInput('available', false);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    rows.set(1, [terminal(1)]);
    fixture.componentRef.setInput('available', true); await settle(fixture);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
  });

  it('starts an empty task when switching with Terminal visible and preserves same-task selections', async () => {
    const { fixture, bridge } = setup([terminal(1)]);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 2 }); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 2 });
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 2 }); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending opening when hidden or switched to another task', async () => {
    const { fixture, bridge, page, rows } = setup();
    let resolve!: (value: BackendResult<TaskTerminalList>) => void;
    bridge.taskTerminalList.mockImplementation(() => new Promise(done => { resolve = done; }));
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(bridge.taskTerminalList).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('visible', false); await settle(fixture);
    resolve(page(1)); await settle(fixture);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
    bridge.taskTerminalList.mockImplementation(async (_scope, taskId) => page(taskId));
    rows.set(2, [terminal(2)]);
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 2 });
    await settle(fixture);
    expect(bridge.taskTerminalList).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(bridge.taskTerminalList).toHaveBeenCalledTimes(2);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
  });

  it('does not retry uncertain startup on refresh or reconnect', async () => {
    const { fixture, bridge, component } = setup();
    bridge.taskTerminalCreate.mockRejectedValue(new Error('Connection lost'));
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(component.store.error()).toContain('Startup outcome is unknown');
    await component.store.refresh(); await settle(fixture);
    fixture.componentRef.setInput('available', false); await settle(fixture);
    fixture.componentRef.setInput('available', true); await settle(fixture);
    expect(bridge.taskTerminalCreate).toHaveBeenCalledTimes(1);
  });

  it('keeps the panel open after a list failure and when other tabs remain, reconciling a failed final close', async () => {
    const { fixture, component, bridge, page, lastClosed } = setup([terminal(1), terminal(1, 2)]);
    bridge.taskTerminalList.mockResolvedValue({ ok: false, error: { code: 'transport', message: 'Offline' } });
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
    bridge.taskTerminalList.mockImplementation(async (_scope, taskId) => page(taskId));
    await component.store.refresh(); await component.close('1'); await settle(fixture);
    expect(lastClosed).not.toHaveBeenCalled();
    bridge.taskTerminalClose.mockRejectedValue(new Error('Connection lost'));
    await component.close('2'); await settle(fixture);
    expect(lastClosed).toHaveBeenCalledTimes(1);
    expect(component.store.snapshot()?.terminals).toHaveLength(1);
    expect(component.store.error()).toContain('Closing outcome is unknown');
  });

  for (const destination of ['hidden', 'task'] as const) it(`hides the panel before cleanup and does not close again after navigating to ${destination}`, async () => {
    const { fixture, bridge, rows, lastClosed } = setup([terminal(1)]);
    fixture.componentRef.setInput('visible', true); await settle(fixture);
    let resolve!: (value: { ok: boolean; value: { closed: boolean } }) => void;
    bridge.taskTerminalClose.mockImplementation(() => new Promise(done => { resolve = done; }));
    const closing = fixture.componentInstance.close('1');
    expect(lastClosed).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.store.snapshot()?.terminals).toHaveLength(0);
    if (destination === 'hidden') fixture.componentRef.setInput('visible', false);
    else {
      rows.set(2, [terminal(2)]);
      fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 2 });
    }
    await settle(fixture);
    rows.set(1, []); resolve({ ok: true, value: { closed: true } });
    await closing; await settle(fixture);
    expect(lastClosed).toHaveBeenCalledTimes(1);
    expect(bridge.taskTerminalCreate).not.toHaveBeenCalled();
  });
});
