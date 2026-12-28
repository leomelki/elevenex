import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { BackendResult, ElevenexBridge, TaskAppRun } from '@elevenex/shared';
import { Subject } from 'rxjs';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { TaskAppsComponent } from './task-apps.component';

const app = (id: string, change: Partial<TaskAppRun> = {}): TaskAppRun => ({
  id, taskId: 2, sessionId: 1, name: 'App ' + id, command: ['pnpm', 'dev'], folder: null, state: 'running', problem: null, detail: null,
  exitCode: null, window: true, createdAt: '2026-12-28T10:00:00.000Z', endedAt: null, ...change,
});
const ok = <T>(value: T) => ({ ok: true as const, value });

describe('Task apps panel', () => {
  let runs: readonly TaskAppRun[], hidden = signal(false);
  const changes = new Subject<number>();
  const bridge = {
    taskAppList: vi.fn<ElevenexBridge['taskAppList']>(async () => ok(runs)),
    taskAppOutput: vi.fn<ElevenexBridge['taskAppOutput']>(async () => ok({ text: '', next: 0, more: false, gap: false })),
    taskAppAct: vi.fn<ElevenexBridge['taskAppAct']>(async () => ok(null)),
    taskAppView: vi.fn(() => ({ send: () => undefined, close: () => undefined })),
    taskAppPopOut: vi.fn(async () => undefined),
    writeClipboardText: vi.fn<ElevenexBridge['writeClipboardText']>(async () => undefined),
  };
  beforeEach(() => {
    runs = []; hidden = signal(false);
    vi.clearAllMocks();
    TestBed.configureTestingModule({ providers: [
      { provide: ELEVENEX_BRIDGE, useValue: bridge }, { provide: WindowVisibilityService, useValue: { hidden } },
    ] });
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

  async function open(inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(TaskAppsComponent), idle = vi.fn();
    fixture.componentInstance.idle.subscribe(idle);
    const set = async (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) fixture.componentRef.setInput(key, value);
      await settle();
    };
    const settle = async () => {
      fixture.detectChanges(); await fixture.whenStable();
      // An action reads the list again once it is done.
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
      fixture.detectChanges();
    };
    await set({ scopeId: 'machine', taskId: 2, changes, ...inputs });
    const element = fixture.nativeElement as HTMLElement;
    const button = (name: string) => [...element.querySelectorAll('button')].find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name);
    return { component: fixture.componentInstance, element, button, set, settle, idle };
  }

  it('shows exactly what would run and starts it only after a click', async () => {
    runs = [app('a', { state: 'asking', window: null, name: 'Viewer', folder: 'apps/x', command: ['pnpm', 'dev server', '', 'a\u202eb'] })];
    const { element, button, settle } = await open();
    expect(element.querySelector('.command')?.textContent).toBe('pnpm "dev server" "" "a\\u202eb"');
    expect(element.querySelector('.request')?.textContent).toContain('in apps/x');
    expect(bridge.taskAppAct).not.toHaveBeenCalled();
    runs = [app('a')];
    button('Launch')!.click(); await settle();
    expect(bridge.taskAppAct).toHaveBeenCalledExactlyOnceWith('machine', 2, 'a', 'allow');
    expect(element.querySelector('ex-app-stream')).not.toBeNull();
  });

  it('guides to what the machine needs and keeps the decision', async () => {
    runs = [app('a', { state: 'asking', window: null, problem: 'macos-session' })];
    const { element, button, set, settle } = await open({ machine: 'Studio Mac', remote: true });
    expect(element.textContent).toContain('Someone at Studio Mac has to do this.');
    button('Copy steps')!.click(); await settle();
    expect(bridge.writeClipboardText.mock.calls[0]![0]).toContain('Unlock the Mac');
    // Asked again, and still not ready: the row says so.
    button('Launch')!.click(); await settle();
    expect(button('Launch')?.disabled).toBe(false);

    runs = [app('a', { problem: 'macos-screen-recording' })];
    changes.next(2); await settle();
    button('Open Elevenex Agent setup on Studio Mac')!.click(); await settle();
    expect(bridge.taskAppAct).toHaveBeenLastCalledWith('machine', 2, 'a', 'help');
    expect(element.textContent).toContain('Sent to Studio Mac. Continue on its screen.');
    expect(element.querySelector('ex-app-stream')).not.toBeNull();
    await set({ machine: 'Mine', remote: false });
    expect(button('Open Elevenex Agent setup')).toBeDefined();
  });

  it('keeps an app that has ended, with its output, and starts it again', async () => {
    runs = [app('a')];
    const { component, element, button, settle, idle } = await open();
    runs = [app('a', { state: 'exited', exitCode: 3, endedAt: '2026-12-28T10:01:00.000Z' })];
    changes.next(2); await settle();
    expect(component.hasActiveApp()).toBe(false);
    expect(element.textContent).toContain('Exit code 3');
    bridge.taskAppOutput.mockResolvedValueOnce(ok({ text: 'It broke.', next: 9, more: false, gap: false }));
    button('Show logs')!.click(); await settle();
    expect(element.querySelector('.logs pre')?.textContent).toBe('It broke.');
    const next = app('b', { state: 'starting', window: null });
    bridge.taskAppAct.mockResolvedValueOnce(ok(next));
    runs = [next, ...runs];
    button('Launch again')!.click(); await settle();
    expect(component.selected()).toBe('b');
    expect(element.textContent).toContain('Starting…');
    expect(idle).not.toHaveBeenCalled();
  });

  it('follows the agent to its next app and keeps few tabs of ended ones', async () => {
    const ended = (id: string) => app(id, { state: 'stopped', endedAt: '2026-12-28T10:01:00.000Z' });
    runs = [app('c'), ended('b'), ended('a')];
    const { component, settle } = await open();
    expect(component.selected()).toBe('c');
    runs = [app('d'), ended('c'), ended('b'), ended('a')];
    changes.next(2); await settle();
    expect(component.selected()).toBe('d');
    expect(component.tabs().map(tab => tab.id)).toEqual(['d', 'c', 'b']);
    // What somebody chose stays, also when others change.
    component.select('b');
    runs = [app('e'), ...runs];
    changes.next(2); await settle();
    expect(component.selected()).toBe('b');
  });

  it('reads only what is new of an output, and only while it is open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    runs = [app('a')];
    const { component, element, button, settle } = await open();
    bridge.taskAppOutput.mockResolvedValueOnce(ok({ text: 'one\n', next: 4, more: false, gap: false }))
      .mockResolvedValueOnce(ok({ text: 'two\n', next: 8, more: false, gap: false }))
      .mockResolvedValueOnce(ok({ text: 'late\n', next: 900, more: false, gap: true }));
    button('Logs')!.click(); await settle();
    await vi.advanceTimersByTimeAsync(1000); await settle();
    expect(element.querySelector('.logs pre')?.textContent).toBe('one\ntwo\n');
    expect(bridge.taskAppOutput.mock.calls.map(call => call[3])).toEqual([null, 4]);
    await vi.advanceTimersByTimeAsync(1000); await settle();
    expect(component.logs()).toBe('late\n');
    button('Logs')!.click(); await settle();
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.taskAppOutput).toHaveBeenCalledTimes(3);
  });

  it('says why something failed and forgets it once the app moved on', async () => {
    runs = [app('a')];
    const { element, button, settle } = await open();
    bridge.taskAppAct.mockResolvedValueOnce({ ok: false, error: { code: 'http', status: 504, reason: 'still-stopping', message: 'App a is still stopping.' } });
    button('Stop app')!.click(); await settle();
    expect(element.querySelector('.error')?.textContent).toContain('No answer');
    runs = [app('a', { state: 'stopped' })];
    changes.next(2); await settle();
    expect(element.querySelector('.error')).toBeNull();
  });

  it('keeps what it knows when a read fails, and says so when it knows nothing', async () => {
    runs = [app('a')];
    const { component, element, button, set, settle } = await open({ machine: 'Studio Mac', remote: true });
    bridge.taskAppList.mockResolvedValue({ ok: false, error: { code: 'transport', message: 'Broken pipe' } });
    changes.next(2); await settle();
    expect(component.run()?.id).toBe('a');
    await set({ taskId: 3 });
    expect(element.querySelector('[role=alert]')?.textContent).toContain('Can\'t reach Studio Mac');
    bridge.taskAppList.mockImplementation(async () => ok(runs));
    runs = [];
    button('Try again')!.click(); await settle();
    expect(element.textContent).toContain('No apps yet');
  });

  it('opens what a link names, once, and never something else instead', async () => {
    runs = [app('one'), app('two')];
    const link = { scopeId: 'machine', taskId: 2, runId: 'two' };
    const { component, element, set } = await open({ link });
    expect(component.selected()).toBe('two');
    await set({ link: null });
    component.select('one');
    await set({ taskId: 3 }); await set({ taskId: 2 });
    expect(component.selected()).toBe('one');
    await set({ link: { ...link, runId: 'gone' } });
    expect(element.textContent).toContain('App not found');
  });

  it('drops replies for a task that is not shown any more, and shows the known list at once', async () => {
    runs = [app('a')];
    const { component, set, settle } = await open();
    let late!: (value: BackendResult<readonly TaskAppRun[]>) => void;
    bridge.taskAppList.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    await set({ taskId: 3 });
    expect(component.runs()).toEqual([]);
    await set({ taskId: 2 });
    expect(component.selected()).toBe('a');
    late(ok([app('foreign')])); await settle();
    expect(component.runs().map(run => run.id)).toEqual(['a']);
  });

  it('reads by itself only without announcements, and never while hidden', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    runs = [app('a')];
    const { component, set, settle } = await open();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(bridge.taskAppList).toHaveBeenCalledTimes(1);
    const tabs = component.tabs();
    await set({ changes: null }); hidden.set(true); await settle();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(bridge.taskAppList).toHaveBeenCalledTimes(1);
    hidden.set(false); await settle();
    await vi.advanceTimersByTimeAsync(2500);
    expect(bridge.taskAppList).toHaveBeenCalledTimes(3);
    expect(component.tabs()).toBe(tabs);
  });

  it('explains a Windows engine without a desktop and asks the owner to switch it', async () => {
    const requested = vi.fn();
    const { component, element, button } = await open({ machine: 'Gaming PC', remote: true, backgroundSession: true });
    component.desktopSessionRequested.subscribe(requested);
    expect(element.textContent).toContain('Sign in to Windows on Gaming PC');
    button('Switch to desktop session')!.click();
    expect(requested).toHaveBeenCalledOnce();
  });

  it('shows one app in a window of its own', async () => {
    runs = [app('one'), app('two')];
    const { component, button } = await open({ standalone: true, link: { scopeId: 'machine', taskId: 2, runId: 'one' } });
    expect(component.tabs().map(tab => tab.id)).toEqual(['one']);
    expect(button('Open in a separate window')).toBeUndefined();
  });
});
