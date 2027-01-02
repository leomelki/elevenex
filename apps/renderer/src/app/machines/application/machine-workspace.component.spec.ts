import { SessionChatDrafts } from '../../session-chat/session-chat-drafts';
import type { BackendResult, ElevenexBridge, TaskAppAction, TaskAppRun, TaskBrowserState, WorkspaceTask } from '@elevenex/shared';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { ConnectedWorkspaceFixture } from '../../../../preview/connected-workspace-fixture';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { WorkspacePanelNavigation } from '../../workspace/workspace-panel-navigation';
import { WorkspacePanelHistory } from '../../workspace/workspace-panel-history';
import { MachineWorkspaceComponent } from './machine-workspace.component';

async function settle(fixture: ComponentFixture<MachineWorkspaceComponent>): Promise<void> {
  for (let pass = 0; pass < 40; pass++) { await Promise.resolve(); fixture.detectChanges(); }
  await fixture.whenStable();
}
function setup(terminalOpen?: ElevenexBridge['taskTerminalOpenPort'], terminalCopy?: ElevenexBridge['taskTerminalCopyPort'], openReview?: ElevenexBridge['taskReviewOpenWindow']) {
  TestBed.configureTestingModule({ providers: [{ provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE },ConnectedWorkspaceFixture, BackendClientService, {
    provide: ELEVENEX_BRIDGE, useFactory: (platform: ConnectedWorkspaceFixture) => Object.assign(platform,
      terminalOpen ? { taskTerminalOpenPort: terminalOpen } : {}, terminalCopy ? { taskTerminalCopyPort: terminalCopy } : {}, openReview ? { taskReviewOpenWindow: openReview } : {}),
    deps: [ConnectedWorkspaceFixture],
  }] });
  return { ...mountWorkspace(), platform: TestBed.inject(ConnectedWorkspaceFixture) };
}
function mountWorkspace() {
  const fixture = TestBed.createComponent(MachineWorkspaceComponent);
  fixture.componentRef.setInput('machine', { id: 'local', name: 'This Mac', kind: 'local', conn: 'live' });
  fixture.componentRef.setInput('active', true);
  fixture.detectChanges();
  return { fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
// Each test mounts the full connected workspace (the first also pays its one-time
// setup), which takes 1–2 s locally and several times longer on a busy CI runner.
describe('Connected workspace composition', { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: !query.includes('max-width'), addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('mounts Terminal on first opening and retains its owner across panel switches', async () => {
    const { fixture, component, root } = setup();
    await settle(fixture);
    const terminal = () => root.querySelector('#workspace-panel-terminal ex-task-terminal');
    expect(terminal()).toBeNull();
    component.store.selectPanel('terminal'); component.store.setPanelOpen(true);
    await settle(fixture);
    const mounted = terminal();
    expect(mounted).not.toBeNull();
    component.store.selectPanel('changes');
    await settle(fixture);
    expect(terminal()).toBe(mounted);
    expect(mounted?.closest('[role="tabpanel"]')?.hasAttribute('inert')).toBe(true);
  });

  it('pins another task’s browser across chats, keeps writing scoped, and restores each place', async () => {
    const { fixture, root, component } = setup();
    const nav = fixture.debugElement.injector.get(WorkspacePanelNavigation);
    const intents = fixture.debugElement.injector.get(PanelToolIntents);
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    component.store.selectPanel('code');
    await settle(fixture);
    intents.openTask({ taskId: '12', tool: 'changes' });
    await settle(fixture);
    component.browserAttention();
    expect(nav.tool()).toBe('changes');
    intents.openTask({ taskId: '12', tool: 'browser' });
    await settle(fixture);
    expect(component.codeTarget()?.taskId).toBe(12);
    expect(component.store.selected()?.sessionId).toBe(101);
    expect(nav.chatMatches()).toBe(false);
    const before = fixture.debugElement.injector.get(SessionChatDrafts).entry(component.store.selected()!);
    component.askTerminal({ scopeId: component.store.scopeId()!, taskId: 12, sessionId: 101, command: 'test', code: 1, output: 'Example' });
    expect(before.text()).toBe('');
    expect(root.querySelector('.tool-title')?.textContent).toContain('Review settlement window');
    nav.pin(true);
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '102' });
    await settle(fixture);
    expect(nav.open()).toBe(true);
    expect(nav.tool()).toBe('browser');
    expect(nav.taskId()).toBe(12);
    nav.pin(false);
    await settle(fixture);
    expect(nav.taskId()).toBe(11);
    expect(nav.tool()).toBe('code');
    expect(root.querySelector('.tool-title')?.textContent?.trim()).toBe('Code');
  });

  it('reopens a closed pinned panel for a chat link without silently repinning it', async () => {
    const { fixture, component } = setup();
    const nav = fixture.debugElement.injector.get(WorkspacePanelNavigation);
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    nav.visit({ taskId: 12, tool: 'changes' });
    nav.pin(true);
    component.closePanel();
    expect(nav.open()).toBe(false);
    component.store.openTerminal({ ...component.store.selected()!, runId: 'terminal' });
    expect(nav.open()).toBe(true);
    expect(nav.pinned()).toBe(false);
    expect([nav.taskId(), nav.tool()]).toEqual([11, 'terminal']);
  });

  it('reveals a detached tab from a different project even when the current panel is pinned', async () => {
    let reveal!: Parameters<NonNullable<ElevenexBridge['onTaskBrowserRevealTask']>>[0];
    const stop = vi.fn();
    TestBed.configureTestingModule({ providers: [{ provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE },ConnectedWorkspaceFixture, BackendClientService, {
      provide: ELEVENEX_BRIDGE,
      useFactory: (platform: ConnectedWorkspaceFixture) => Object.assign(platform, {
        onTaskBrowserRevealTask: (fn: typeof reveal) => { reveal = fn; return stop; },
      }),
      deps: [ConnectedWorkspaceFixture],
    }] });
    const { fixture, component } = mountWorkspace();
    const nav = fixture.debugElement.injector.get(WorkspacePanelNavigation);
    await settle(fixture);
    await component.store.selectProject('1');
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    nav.visit({ taskId: 12, tool: 'changes' });
    nav.pin(true);
    await reveal({ scopeId: component.store.scopeId()!, taskId: 13 });
    await settle(fixture);
    expect(component.store.activeProject()).toBe('all');
    expect([nav.task()?.id, nav.tool(), nav.open()]).toEqual([13, 'browser', true]);
    expect(nav.taskError()).toBeUndefined();
    fixture.destroy();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('refreshes only the current off-page panel and ignores a late read after switching', async () => {
    const { fixture, component, platform } = setup();
    const nav = fixture.debugElement.injector.get(WorkspacePanelNavigation);
    await settle(fixture);
    const task = { ...component.store.taskRecord(11)!, id: 567 };
    let state: WorkspaceTask['state'] = 'preparing';
    let finish: (() => void) | undefined;
    const original = platform.workspaceTask.bind(platform);
    const read = vi.spyOn(platform, 'workspaceTask').mockImplementation(async (scope, id) => {
      if (id !== task.id) return original(scope, id);
      if (state === 'finished') await new Promise<void>(resolve => { finish = resolve; });
      return { ok: true, value: { ...task, state } };
    });
    nav.visit({ taskId: task.id, tool: 'changes' });
    await settle(fixture);
    expect(nav.task()?.state).toBe('preparing');
    state = 'ready';
    await component.store.refresh();
    await settle(fixture);
    expect(nav.task()?.state).toBe('ready');
    state = 'finished';
    await component.store.refresh();
    await component.store.refresh();
    await settle(fixture);
    expect(read.mock.calls.filter(call => call[1] === task.id)).toHaveLength(3);
    nav.visit({ taskId: 11, tool: 'changes' });
    await settle(fixture);
    finish?.();
    await settle(fixture);
    expect(nav.task()?.id).toBe(11);
  });

  it.each([false, true])('waits for the browser read before picking and cancels on chat change (%s)', async switchChat => {
    const { fixture, component, platform } = setup();
    const nav = fixture.debugElement.injector.get(WorkspacePanelNavigation);
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    const selected = component.store.selected()!;
    const sample = (taskId: number): TaskBrowserState => ({
      scopeId: selected.scopeId, taskId, revision: 1, surfaceEpoch: 0, controlsFocus: 0,
      active: 'sample', picked: null, picking: false, pickerMessage: null, feedback: false, ports: [], privacy: 'content-withheld',
      tabs: [{ id: 'sample', title: 'Sample', url: 'https://example.test/', by: 'you', driver: 'you',
        agentSessionId: null, generation: 1, loading: false, ready: true, canGoBack: false, error: null,
        errors: 0, width: 'full', theme: 'system', slowNetwork: false, waiting: false }],
    });
    let finish!: () => void;
    const read = new Promise<void>(resolve => { finish = resolve; });
    const commands = vi.fn<ElevenexBridge['taskBrowserCommand']>(async (_, id) => ({ ok: true, value: sample(id) }));
    Object.assign(platform, {
      taskBrowserRead: async (_: string, id: number) => {
        if (id === 11) await read;
        return { ok: true, value: sample(id) };
      },
      taskBrowserCommand: commands,
    });
    nav.visit({ taskId: 12, tool: 'browser' });
    await settle(fixture);
    component.pickBrowserElement({ ...selected, tabId: 'sample' });
    await settle(fixture);
    expect(commands).not.toHaveBeenCalled();
    if (switchChat) component.store.selectSession({ taskId: '11', sessionId: '102' });
    finish();
    await settle(fixture);
    if (switchChat) expect(commands).not.toHaveBeenCalled();
    else expect(commands).toHaveBeenCalledExactlyOnceWith(selected.scopeId, 11, { kind: 'pick', enabled: true });
  });

  it('walks back and forward between normal task tools without replaying resource actions', async () => {
    const { fixture, component } = setup();
    const history = fixture.debugElement.injector.get(WorkspacePanelHistory);
    const nav = fixture.debugElement.injector.get(WorkspacePanelNavigation);
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    nav.visit({ taskId: 11, tool: 'code' });
    await settle(fixture);
    nav.visit({ taskId: 12, tool: 'terminal' });
    await settle(fixture);
    await history.go(-1);
    await settle(fixture);
    expect([nav.taskId(), nav.tool()]).toEqual([11, 'code']);
    await history.go(1);
    await settle(fixture);
    expect([nav.taskId(), nav.tool()]).toEqual([12, 'terminal']);
    expect(component.store.selected()?.sessionId).toBe(101);
  });

  it('keeps the separate review action in the Changes panel', async () => {
    const open = vi.fn(async () => undefined);
    const { fixture, component, root } = setup(undefined, undefined, open);
    await settle(fixture);
    const task = root.querySelector('[data-task-id="11"]')!;
    expect(task.querySelector('header button[aria-label^="Review changes in"]')).toBeNull();

    await component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    component.reviewWorkingTree();
    await settle(fixture);
    const action = root.querySelector<HTMLButtonElement>('ex-session-chat-review button[aria-label="Open in a new window"]')!;
    action.click();
    expect(open).toHaveBeenCalledExactlyOnceWith(component.store.scopeId(), expect.objectContaining({
      taskId: 11, comparison: 'uncommitted',
    }));
  });

  it('retains the selected Changes review through an inert closing slide, then disposes it', async () => {
    const {fixture,component,root}=setup(); await settle(fixture);
    component.store.selectSession({taskId:'11',sessionId:'101'}); await settle(fixture);
    const selected=component.store.selected(); if (!selected) throw new Error('Session was not selected');
    component.review({...selected,turnId:'turn-one'}); component.wideReview.set(true); await settle(fixture);
    const review=root.querySelector('ex-session-chat-review'); expect(review).not.toBeNull();
    const panel=root.querySelector<HTMLElement>('ex-app-shell .panel'); if (!panel) throw new Error('Panel was not mounted');
    let finish!: () => void;
    const finished=new Promise<void>(resolve=>{finish=resolve;});
    Object.defineProperty(panel,'getAnimations',{value:()=>[{transitionProperty:'width',finished}]});
    component.closePanel(); await settle(fixture);
    await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
    expect(root.querySelector('ex-session-chat-review')).toBe(review);
    expect(panel.hasAttribute('inert')).toBe(true);
    finish(); await Promise.resolve(); await settle(fixture);
    expect(root.querySelector('ex-session-chat-review')).toBeNull();
  });

  it('routes the selected Changes row to Code as a literal path on the current task', async () => {
    const { fixture, component, platform, root } = setup();
    const path = '/outside/notes%20#L2.md';
    vi.spyOn(platform, 'sessionChatChanges').mockImplementation(async (_scope, input) => ({
      ok: true, value: { turnId: input.turnId, revision: 'a'.repeat(64), offset: 0,
        files: [{ path, status: 'M', add: 1, del: 0 }], total: 1, nextOffset: null, content: null },
    }));
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    const selected = component.store.selected()!;
    const review = { ...selected, turnId: 'turn-one' };
    component.review(review);
    await settle(fixture);
    const open = root.querySelector<HTMLButtonElement>(`button[aria-label="Open ${path} in Code"]`);
    expect(open).not.toBeNull();
    open?.click();
    expect(component.codeFile()).toEqual({
      scopeId: selected.scopeId, taskId: selected.taskId, file: { path, fromChanges: true },
    });
    expect(component.panel()).toBe('code');
    expect(component.wideReview()).toBe(true);

    component.store.selectSession({ taskId: '12', sessionId: '103' });
    await settle(fixture);
    component.openCode(review, path);
    expect(component.codeFile()).toBeNull();
  });

  it('loads navigation and the task header, retaining a read-only view behind Home', async () => {
    const { fixture, component, root } = setup();
    await settle(fixture);
    expect(component.store.projects()).toHaveLength(2);
    expect(root.querySelector('ex-title-bar')).toBeNull();
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    expect(root.querySelector('ex-workspace-task-header')).not.toBeNull();
    expect(root.querySelector('ex-chat')).not.toBeNull();
    expect(root.querySelector('ex-composer')).not.toBeNull();
    expect(root.querySelector('textarea')).not.toBeNull();
    expect(root.querySelector('ex-agent-picker button.trigger')?.getAttribute('aria-label')).toContain('Codex');
    fixture.componentRef.setInput('active', false);
    await settle(fixture);
    expect(component.store.selected()?.sessionId).toBe(101);
    expect(component.store.projects()).toHaveLength(2);
    expect(root.hasAttribute('inert')).toBe(true);
  });

  it('restores Apps across session and task switches and falls back only when the task has none', async () => {
    const { fixture, component, platform, root } = setup();
    let runs: readonly TaskAppRun[] = [];
    const proposal: TaskAppRun = {
      taskId: 11, id: 'demo', sessionId: 101, name: 'Dev app', command: ['pnpm', 'dev'], folder: null, state: 'asking', problem: null, detail: null,
      exitCode: null, window: null, createdAt: '2026-12-28T10:00:00.000Z', endedAt: null,
    };
    const operations = {
      taskAppList: vi.fn(async (_scope: string, task: number): Promise<BackendResult<readonly TaskAppRun[]>> => ({ ok: true, value: task === 11 ? runs : [] })),
      taskAppAct: async (_scope: string, _task: number, _run: string, action: TaskAppAction): Promise<BackendResult<TaskAppRun | null>> => {
        runs = [{ ...proposal, state: action === 'allow' ? 'running' : 'stopped' }];
        return { ok: true, value: null };
      },
      taskAppView: () => ({ send: () => undefined, close: () => undefined }),
    };
    Object.assign(platform, operations);
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    expect(operations.taskAppList).not.toHaveBeenCalled();
    component.togglePanel();
    await settle(fixture);
    const appsTab = () => root.querySelector<HTMLButtonElement>('[data-panel-tool="apps"]');
    expect(appsTab()).toBeNull();

    const selected = component.store.selected()!;
    runs = [proposal];
    let finishLaunchRead!: (result: BackendResult<readonly TaskAppRun[]>) => void;
    operations.taskAppList.mockImplementationOnce(() => new Promise(resolve => { finishLaunchRead = resolve; }));
    component.store.openApp({ ...selected, runId: proposal.id });
    await settle(fixture);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    expect(component.store.appLink()).toBeNull();
    finishLaunchRead({ ok: true, value: runs });
    await settle(fixture);
    root.querySelector<HTMLButtonElement>('[aria-label="App launch request"] button[data-variant=primary]')!.click();
    await settle(fixture);
    expect(root.querySelector('ex-task-apps .app-status')?.textContent).toContain('Running');

    // What was stopped stays to be looked at and started again, until something else is chosen.
    root.querySelector<HTMLButtonElement>('ex-task-apps button[aria-label="Stop app"]')!.click();
    await settle(fixture);
    expect(root.querySelector('ex-task-apps .app-status')?.textContent).toContain('Stopped');
    expect(component.panel()).toBe('apps');
    root.querySelector<HTMLButtonElement>('[data-panel-tool="changes"]')!.click();
    await settle(fixture);
    expect(appsTab()).toBeNull();

    runs = [{ ...proposal, state: 'running' }];
    component.store.openApp({ ...selected, runId: proposal.id });
    await settle(fixture);
    root.querySelector<HTMLButtonElement>('[data-panel-tool="changes"]')!.click();
    await settle(fixture);
    appsTab()!.click();
    await settle(fixture);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    const readCount = operations.taskAppList.mock.calls.length;
    component.store.selectSession({ taskId: '11', sessionId: '102' });
    await settle(fixture);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    expect(operations.taskAppList).toHaveBeenCalledTimes(readCount);

    let finishOtherTask!: (result: BackendResult<readonly TaskAppRun[]>) => void;
    operations.taskAppList.mockImplementationOnce(() => new Promise(resolve => { finishOtherTask = resolve; }));
    component.store.selectSession({ taskId: '12', sessionId: '103' });
    expect(component.panelOpen()).toBe(false);
    component.togglePanel();
    await settle(fixture);
    expect(operations.taskAppList).toHaveBeenLastCalledWith(selected.scopeId, 12);
    expect(appsTab()).toBeNull();
    expect(component.panel()).toBe('changes');
    expect(root.querySelector('ex-task-apps .app-status')).toBeNull();

    let finishReturn!: (result: BackendResult<readonly TaskAppRun[]>) => void;
    operations.taskAppList.mockImplementationOnce(() => new Promise(resolve => { finishReturn = resolve; }));
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    expect(operations.taskAppList).toHaveBeenLastCalledWith(selected.scopeId, 11);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('ex-task-apps .app-status')?.textContent).toContain('Dev app: Running');
    finishOtherTask({ ok: true, value: [] });
    await settle(fixture);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    runs = [];
    finishReturn({ ok: true, value: runs });
    await settle(fixture);
    expect(appsTab()).toBeNull();
    expect(component.panel()).toBe('changes');
  });

  for (const dispose of [false, true]) it(`prepares navigation while inert and ${dispose ? 'cancels its paint notification on destruction' : 'acknowledges the paint boundary'}`, async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++nextFrame, callback); return nextFrame; });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
    const { fixture, component, root } = setup();
    fixture.componentRef.setInput('active', false);
    fixture.componentRef.setInput('preparing', true);
    const prepared = vi.fn(); component.prepared.subscribe(prepared);
    await settle(fixture);
    expect(component.store.projects()).toHaveLength(2);
    expect(root.hasAttribute('inert')).toBe(true);
    expect(prepared).not.toHaveBeenCalled();
    const firstPaint = [...frames.entries()];
    for (const [id, callback] of firstPaint) { frames.delete(id); callback(0); }
    expect(prepared).not.toHaveBeenCalled();
    if (dispose) { fixture.destroy(); expect(cancel).toHaveBeenCalled(); }
    for (const callback of [...frames.values()]) callback(16);
    if (dispose) expect(prepared).not.toHaveBeenCalled();
    else {
      expect(prepared).toHaveBeenCalledExactlyOnceWith({ machineId: 'local', generation: 0 });
      frames.clear();
      fixture.componentRef.setInput('generation', 1);
      await settle(fixture);
      for (const [id, callback] of [...frames.entries()]) { frames.delete(id); callback(32); }
      for (const callback of [...frames.values()]) callback(48);
      expect(prepared).toHaveBeenLastCalledWith({ machineId: 'local', generation: 1 });
      expect(prepared).toHaveBeenCalledTimes(2);
    }
  });

  it('opens wider review with its shortcut and restores the main region with Escape', async () => {
    const { fixture, component, root } = setup();
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', ctrlKey: true, shiftKey: true, bubbles: true }));
    await settle(fixture);
    expect(component.panelOpen()).toBe(true);
    expect(component.wideReview()).toBe(true);
    expect(root.querySelector('main')?.hasAttribute('inert')).toBe(true);
    root.querySelector('ex-app-shell')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle(fixture);
    expect(component.wideReview()).toBe(false);
    expect(root.querySelector('main')?.hasAttribute('inert')).toBe(false);
    component.closePanel();
    await settle(fixture);
    expect(root.querySelector('.panel')?.hasAttribute('inert')).toBe(true);
  });

  it('shares panel visibility across sessions of one task and restores other tasks independently after restart', async () => {
    const { fixture, component, root } = setup();
    await settle(fixture);
    await component.store.selectProject('1');
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    component.togglePanel();
    component.wideReview.set(true);
    await settle(fixture);
    expect(root.querySelector('ex-panel-target-picker')).toBeNull();
    component.store.selectSession({ taskId: '12', sessionId: '103' });
    expect(component.panelOpen()).toBe(false);
    expect(component.wideReview()).toBe(false);
    component.togglePanel();
    component.store.selectSession({ taskId: '11', sessionId: '102' });
    expect(component.panelOpen()).toBe(true);
    component.closePanel();
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    expect(component.panelOpen()).toBe(false);
    await settle(fixture);
    fixture.destroy();

    const { fixture: reopened, component: owner } = mountWorkspace();
    await settle(reopened);
    expect(owner.store.selected()?.sessionId).toBe(101);
    expect(owner.panelOpen()).toBe(false);
    owner.store.selectSession({ taskId: '12', sessionId: '103' });
    expect(owner.panelOpen()).toBe(true);
    owner.store.selectSession({ taskId: '11', sessionId: '102' });
    expect(owner.panelOpen()).toBe(false);
  });

  it('resumes the project, conversation and panel after recreating the workspace, and keeps each backend separate', async () => {
    const { fixture, component, platform } = setup();
    await settle(fixture);
    await component.store.selectProject('1');
    component.store.selectSession({ taskId: '11', sessionId: '102' });
    component.store.selectPanel('browser'); component.store.setPanelOpen(true);
    await settle(fixture);
    fixture.destroy();
    const reopened = TestBed.createComponent(MachineWorkspaceComponent);
    reopened.componentRef.setInput('machine', { id: 'local', name: 'This Mac', kind: 'local', conn: 'live' });
    reopened.componentRef.setInput('active', true);
    await settle(reopened);
    const owner = reopened.componentInstance;
    expect(owner.store.activeProject()).toBe('1');
    expect(owner.store.selected()?.sessionId).toBe(102);
    expect(owner.panel()).toBe('browser'); expect(owner.panelOpen()).toBe(true);

    const host = await platform.saveRemoteHost({ name: 'Other backend', host: 'dev' });
    await platform.selectEnvironment({ kind: 'remote', hostId: host.id }); platform.ready();
    reopened.componentRef.setInput('machine', { id: host.id, name: host.name, kind: 'ssh', conn: 'live' });
    await settle(reopened);
    expect(owner.store.selected()).toBeNull(); expect(owner.panelOpen()).toBe(false);
    await owner.store.selectProject('2'); owner.store.selectSession({ taskId: '13', sessionId: '104' });
    owner.store.selectPanel('changes'); owner.store.setPanelOpen(true); owner.wideReview.set(true);
    await settle(reopened);
    await platform.selectEnvironment({ kind: 'local' });
    reopened.componentRef.setInput('machine', { id: 'local', name: 'This Mac', kind: 'local', conn: 'live' });
    await settle(reopened);
    expect(owner.store.selected()?.sessionId).toBe(102);
    expect(owner.panel()).toBe('browser'); expect(owner.wideReview()).toBe(false);
    await platform.selectEnvironment({ kind: 'remote', hostId: host.id }); platform.ready();
    reopened.componentRef.setInput('machine', { id: host.id, name: host.name, kind: 'ssh', conn: 'live' });
    await settle(reopened);
    expect(owner.store.activeProject()).toBe('2'); expect(owner.store.selected()?.sessionId).toBe(104);
    expect(owner.panel()).toBe('changes'); expect(owner.wideReview()).toBe(true);
    expect((reopened.nativeElement as HTMLElement).querySelector('main')?.hasAttribute('inert')).toBe(true);
    expect(document.activeElement?.closest('ex-workspace-panels')).not.toBeNull();
    owner.closePanel(); await settle(reopened); reopened.destroy();
    const closed = TestBed.createComponent(MachineWorkspaceComponent);
    closed.componentRef.setInput('machine', { id: host.id, name: host.name, kind: 'ssh', conn: 'live' });
    closed.componentRef.setInput('active', true);
    await settle(closed);
    expect(closed.componentInstance.panelOpen()).toBe(false);
    expect(closed.componentInstance.wideReview()).toBe(false);
  });

  describe('the chat that work begins in', () => {
    beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false); });
    const field = (root: HTMLElement) => root.querySelector<HTMLTextAreaElement>('ex-start-chat textarea');
    function type(root: HTMLElement, text: string): void {
      const area = field(root)!;
      area.value = text; area.dispatchEvent(new Event('input'));
    }
    const enter = (root: HTMLElement) => field(root)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const bubble = (root: HTMLElement, within = '') => root.querySelector(within + ' ex-message')?.textContent?.trim();

    it('is there before the machine and with no projects, and says what it could not read', async () => {
      const { fixture, component, platform, root } = setup();
      platform.empty(); platform.setLocal({ phase: 'starting', version: null });
      await settle(fixture);
      expect(field(root)).not.toBeNull();
      expect(document.activeElement === field(root) || !root.isConnected).toBe(true);
      expect(root.querySelector('ex-start-chat .notice')?.textContent).toContain('Connecting to This Mac');
      platform.ready(); await settle(fixture);
      expect(root.querySelector('ex-start-place')?.textContent).toContain('website');
      platform.failure(); await settle(fixture);
      expect(component.store.error()).toBeTruthy();
      expect(root.querySelector('ex-start-chat .notice button')?.textContent).toContain('Try again');
      platform.recoverWorkspace(); await settle(fixture);
      expect(root.querySelector('ex-start-place')).not.toBeNull();
    });

    it('sends what was written while the machine connected, once, and keeps the field through the connection', async () => {
      const { fixture, component, platform, root } = setup();
      platform.empty(); platform.starts.pace = null; platform.setLocal({ phase: 'starting', version: null });
      await settle(fixture);
      type(root, 'Add dark mode'); enter(root); await settle(fixture);
      expect(bubble(root, 'ex-start-chat')).toContain('Add dark mode');
      expect(platform.starts.requests).toHaveLength(0);
      type(root, 'And a switch for it');
      platform.ready(); await settle(fixture);
      expect(platform.starts.requests).toEqual([{ requestId: expect.any(String), text: 'Add dark mode', paths: ['/preview/website'] }]);
      expect(component.store.selected()?.sessionId).toBe([...platform.starts.receipts.values()][0]?.session);
      // The conversation takes over at once, and it is the page of a lead before there is one.
      await vi.waitFor(async () => { await settle(fixture); expect(root.querySelector('ex-start-chat') === null).toBe(true); }, { timeout: 3000 });
      const title = root.querySelector('ex-lead-place .path h1');
      expect(title?.textContent).toContain('Add dark mode');
      expect(bubble(root, 'ex-session-chat')).toContain('Add dark mode');
      expect(root.querySelector<HTMLTextAreaElement>('ex-session-chat textarea')?.value).toBe('And a switch for it');
      expect(root.querySelectorAll('ex-lead-outline .goal')).toHaveLength(1);
      for (let step = 0; step < 3; step++) { platform.starts.next(); await settle(fixture); }
      await vi.waitFor(async () => { await settle(fixture); expect(component.leads.lead()).toBe(true); }, { timeout: 3000 });
      expect(root.querySelector('ex-lead-place .path h1')).toBe(title);
      expect(root.querySelectorAll('ex-lead-outline .goal')).toHaveLength(1);
      expect(component.leads.tab()).toBe('Conversation');
      expect(platform.starts.requests).toHaveLength(1);
    });

    it('opens with N and New, starts in the project of the rail, and goes back with Escape', async () => {
      const { fixture, component, platform, root } = setup();
      await settle(fixture);
      component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
      expect(root.querySelector('ex-start-chat')).toBeNull();
      component.shortcut(new KeyboardEvent('keydown', { key: 'n' })); await settle(fixture);
      expect(root.querySelector('ex-start-chat')).not.toBeNull();
      field(root)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await settle(fixture);
      expect(root.querySelector('ex-start-chat')).toBeNull();
      expect(component.store.selected()?.sessionId).toBe(101);
      component.leads.creating.set(true); await settle(fixture);
      type(root, 'Faster'); root.querySelector<HTMLButtonElement>('ex-project-rail [data-project-id="2"] button, ex-project-rail button[data-project-id="2"]')!.click(); await settle(fixture);
      expect(component.store.activeProject()).toBe('2');
      expect(root.querySelector('ex-start-place')?.textContent).toContain('Storefront');
      expect(field(root)?.value).toBe('Faster');
      type(root, 'Faster checkout'); enter(root); await settle(fixture);
      expect(platform.starts.requests[0]).toMatchObject({ projectId: 2, text: 'Faster checkout' });
      expect(platform.starts.requests[0]?.paths).toBeUndefined();
    });

    it('gives way to a conversation opened in another project, and keeps what was written', async () => {
      const { fixture, component, root } = setup();
      await settle(fixture);
      await component.store.selectProject('1'); component.leads.creating.set(true); await settle(fixture);
      type(root, 'Later'); await settle(fixture);
      await component.store.selectProject('2'); component.store.selectSession({ taskId: '13', sessionId: '104' });
      await settle(fixture);
      expect(component.store.selected()?.sessionId).toBe(104);
      expect(field(root)).toBeNull();
      component.leads.creating.set(true); await settle(fixture);
      expect(field(root)?.value).toBe('Later');
    });

    it('shows a message that the engine still holds after a reload, and what stopped it', async () => {
      const { fixture, component, platform, root } = setup();
      await settle(fixture);
      platform.starts.pace = null;
      const receipt = await platform.workspaceStart('scope', { requestId: 'f5a4d1f0-6f2b-4c0e-9d3e-1f2a3b4c5d6e', text: 'Sent from another window' });
      if (!receipt.ok) throw new Error('No receipt');
      await settle(fixture);
      await component.store.openSession(component.store.scopeId()!, { taskId: receipt.value.task, sessionId: receipt.value.session }); await settle(fixture);
      expect(bubble(root, 'ex-session-chat')).toContain('Sent from another window');
      expect(root.querySelector('ex-session-chat ex-turn')?.textContent).toContain('Preparing the workspace');
      expect(root.querySelector('.workspace-recovery')).toBeNull();
      await vi.waitFor(() => expect(platform.rows.followers).toBe(1));
      platform.starts.fail('message'); await settle(fixture);
      const action = () => [...root.querySelectorAll<HTMLButtonElement>('ex-session-chat ex-turn button')].find(button => button.textContent?.includes('Edit and send'));
      expect(root.querySelector('ex-session-chat ex-turn')?.textContent).toContain('signed out');
      action()!.click(); await settle(fixture);
      expect(root.querySelector<HTMLTextAreaElement>('ex-session-chat textarea')?.value).toBe('Sent from another window');
      expect(action()).toBeUndefined();
    });
  });
  it('stages terminal context only in the matching selected conversation and never sends it', async () => {
    const { fixture, component, platform } = setup(); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    const selected = component.store.selected()!;
    const entry = fixture.debugElement.injector.get(SessionChatDrafts).entry(selected);
    entry.setText('Keep this writing.');
    const question = { scopeId: selected.scopeId, taskId: selected.taskId, sessionId: selected.sessionId, command: 'npm test', code: 7, output: 'failure context' };
    component.askTerminal({ ...question, sessionId: 102 });
    component.askTerminal({ ...question, scopeId: 'stale-scope' });
    expect(entry.text()).toBe('Keep this writing.');
    component.askTerminal(question); await settle(fixture);
    expect(entry.text()).toContain('Keep this writing.'); expect(entry.text()).toContain('failure context');
    expect(platform.sentChatActions).toHaveLength(0);
  });

  it.each(['reply', 'throw'])('opens a newly selected terminal service during an earlier launch and ignores its failed %s', async mode => {
    const pending: { resolve: (reply: BackendResult<{ readonly url: string }>) => void; reject: (error: Error) => void }[] = [];
    const open = vi.fn<ElevenexBridge['taskTerminalOpenPort']>(() => new Promise((resolve, reject) => { pending.push({ resolve, reject }); }));
    const { fixture, component } = setup(open); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    const selected = component.store.selected()!;
    const first = { scopeId: selected.scopeId, taskId: selected.taskId, terminalId: 1, port: 3000 };
    const second = { ...first, terminalId: 2, port: 4000 };
    component.openTerminalPort(first);
    component.openTerminalPort(second);
    expect(open).toHaveBeenCalledTimes(2);
    if (mode === 'throw') pending[0]!.reject(new Error('Earlier failure'));
    else pending[0]!.resolve({ ok: false, error: { code: 'transport', message: 'Earlier failure' } });
    await settle(fixture);
    expect(component.terminalBrowserBusy()).toBe(true);
    expect(component.terminalBrowserError()).toBe('');
    pending[1]!.resolve({ ok: true, value: { url: 'http://127.0.0.1:4000/' } }); await settle(fixture);
    expect(component.terminalBrowserBusy()).toBe(false);
    expect(component.selectedTerminalBrowser()).toBe(second);
  });

  it('opens the external browser once, keeps Terminal visible and exposes its actual forwarded address', async () => {
    let finish!: (reply: BackendResult<{ readonly url: string }>) => void;
    const open = vi.fn<ElevenexBridge['taskTerminalOpenPort']>(() => new Promise(resolve => { finish = resolve; }));
    const { fixture, component } = setup(open); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    component.store.selectPanel('terminal'); component.store.setPanelOpen(true);
    const selected = component.store.selected()!;
    const intent = { scopeId: selected.scopeId, taskId: selected.taskId, terminalId: 1, port: 4200 };
    component.openTerminalPort(intent);
    component.openTerminalPort({ ...intent });
    expect(open).toHaveBeenCalledExactlyOnceWith(selected.scopeId, { taskId: selected.taskId, terminalId: 1, port: 4200 });
    expect(component.panel()).toBe('terminal'); expect(component.panelOpen()).toBe(true);
    expect(component.terminalBrowserState()?.busy).toBe(true);
    finish({ ok: true, value: { url: 'http://127.0.0.1:24567/app/' } });
    await settle(fixture);
    expect(component.terminalBrowserState()).toEqual({ terminalId: 1, port: 4200, busy: false, error: '', url: 'http://127.0.0.1:24567/app/' });
    component.store.selectSession({ taskId: '13', sessionId: '104' }); await settle(fixture);
    expect(component.terminalBrowserState()).toBeNull();
  });

  it('copies the resolved forwarded URL without opening the browser, with failure and retry feedback', async () => {
    const open = vi.fn<ElevenexBridge['taskTerminalOpenPort']>();
    const copy = vi.fn<ElevenexBridge['taskTerminalCopyPort']>(async () => ({ ok: true, value: { url: 'https://127.0.0.1:24567/app/' } }))
      .mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Could not copy the URL.' } });
    const { fixture, component } = setup(open, copy); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    const selected = component.store.selected()!;
    const intent = { scopeId: selected.scopeId, taskId: selected.taskId, terminalId: 1, port: 4200 };
    component.openTerminalPort(intent, true);
    expect(component.terminalBrowserState()?.copyBusy).toBe(true);
    component.openTerminalPort({ ...intent }, true);
    await settle(fixture);
    expect(copy).toHaveBeenCalledExactlyOnceWith(selected.scopeId, { taskId: selected.taskId, terminalId: 1, port: 4200 });
    expect(open).not.toHaveBeenCalled();
    expect(component.terminalBrowserState()?.copied).toBeUndefined();
    expect(component.terminalBrowserState()?.error).toContain('Could not copy');
    component.openTerminalPort({ ...intent }, true); await settle(fixture);
    expect(component.terminalBrowserState()).toMatchObject({ copied: true, busy: false, error: '', url: 'https://127.0.0.1:24567/app/' });
    expect(open).not.toHaveBeenCalled();
  });

  it('ignores late copy feedback after switching tasks', async () => {
    let finish!: (reply: Awaited<ReturnType<ElevenexBridge['taskTerminalCopyPort']>>) => void;
    const resolve = vi.fn<ElevenexBridge['taskTerminalCopyPort']>(() => new Promise(done => { finish = done; }));
    const { fixture, component } = setup(undefined, resolve); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    const selected = component.store.selected()!;
    component.openTerminalPort({ scopeId: selected.scopeId, taskId: selected.taskId, terminalId: 1, port: 4200 }, true);
    component.store.selectSession({ taskId: '13', sessionId: '104' }); await settle(fixture);
    finish({ ok: true, value: { url: 'http://127.0.0.1:24567/' } }); await settle(fixture);
    expect(component.terminalCopied()).toBe(false); expect(component.terminalBrowserState()).toBeNull();
  });

});
