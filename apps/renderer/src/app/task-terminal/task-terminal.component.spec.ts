import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { BackendResult, TaskTerminal, TaskTerminalList, TerminalBrowserIntent } from '@elevenex/shared';
import { Subject } from 'rxjs';
import { gate, TerminalEngineFixture, terminalRow } from '../../../preview/terminal-engine-fixture';
import { BackendClientService, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { TaskTerminalComponent, type TerminalQuestion } from './task-terminal.component';
import { TerminalSurface } from './terminal-surface';

vi.hoisted(() => vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })));

async function settle(fixture: ComponentFixture<TaskTerminalComponent>): Promise<void> {
  for (let pass = 0; pass < 30; pass++) { await Promise.resolve(); fixture.detectChanges(); }
  await fixture.whenStable();
}
const handle = '79899b23-e16c-435d-9a57-22b0c5b407ce';
const agent = { handle, sessionId: 7, state: 'running', keyboard: 'agent', shared: false, proposal: null, detail: null } as const;

function setup(...rows: TaskTerminal[]) {
  const engine = new TerminalEngineFixture(), hidden = signal(false), changes = new Subject<number>();
  for (const row of rows) engine.open(row);
  engine.changed = task => changes.next(task);
  const scope = signal<{ revision: number; scope: { id: string } | null }>({ revision: 1, scope: { id: 'scope' } });
  TestBed.configureTestingModule({ providers: [
    { provide: WindowVisibilityService, useValue: { hidden } }, { provide: BackendClientService, useValue: { state: scope } }, { provide: ELEVENEX_BRIDGE, useValue: engine },
  ] });
  // Keep the real xterm DOM, ANSI parser and input path. jsdom cannot measure
  // cells or create WebGL contexts, so omit only those browser layout adapters.
  const surfaces: TerminalSurface[] = [];
  vi.spyOn(TerminalSurface.prototype, 'attach').mockImplementation(function (this: TerminalSurface, host) {
    if (!this.terminal.element) { this.terminal.open(host); surfaces.push(this); } else host.append(this.terminal.element);
  });
  vi.spyOn(TerminalSurface.prototype, 'fit').mockImplementation(() => {});
  const fixture = TestBed.createComponent(TaskTerminalComponent), component = fixture.componentInstance;
  const show = (input: Partial<Record<'visible' | 'available' | 'link' | 'selection' | 'sessionId' | 'askAvailable' | 'restoreOnly' | 'browserState' | 'machineId', unknown>>) => {
    for (const [name, value] of Object.entries(input)) fixture.componentRef.setInput(name, value);
    return settle(fixture);
  };
  fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1 });
  fixture.componentRef.setInput('changes', changes);
  const lastClosed = vi.fn();
  component.lastClosed.subscribe(lastClosed);
  document.body.append(fixture.nativeElement);
  const root = fixture.nativeElement as HTMLElement;
  const text = (surface = surfaces.at(-1)!) => surface.terminal.buffer.active.getLine(surface.terminal.buffer.active.cursorY)?.translateToString(true);
  const enabled = () => !surfaces.at(-1)?.terminal.options.disableStdin;
  const live = async (id = 1) => {
    await vi.waitFor(async () => { await settle(fixture); expect(engine.view(id)?.heard.some(message => message.type === 'drawn')).toBe(true); });
  };
  return { fixture, component, engine, surfaces, show, hidden, scope, lastClosed, root, text, enabled, live };
}

describe('The terminal panel', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });
  afterEach(() => { document.querySelectorAll('[ng-version]').forEach(node => node.remove()); TestBed.resetTestingModule(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('opens one terminal when it is shown for the first time, and never again by itself', async () => {
    const { component, engine, show, live, lastClosed, hidden, scope, fixture } = setup();
    await settle(fixture);
    expect(engine.lists).toBe(0);
    await show({ visible: true });
    await live();
    expect(engine.created).toEqual([{ taskId: 1 }]);
    await show({ visible: false });
    await show({ visible: true });
    hidden.set(true); await settle(fixture);
    hidden.set(false); await settle(fixture);
    scope.set({ revision: 2, scope: null }); await settle(fixture);
    scope.set({ revision: 3, scope: { id: 'scope' } }); await settle(fixture);
    expect(engine.created).toHaveLength(1);
    await component.close('1');
    expect(lastClosed).toHaveBeenCalledOnce();
    await settle(fixture);
    expect(engine.created).toHaveLength(1);
    // The person opens the panel again.
    await show({ visible: false });
    await show({ visible: true });
    await vi.waitFor(() => expect(engine.created).toHaveLength(2));
  });

  it('opens a new one if the engine is another one that has none', async () => {
    const { engine, show, live, scope } = setup(terminalRow(1));
    await show({ visible: true });
    await live();
    // A new connection to the same engine.
    scope.set({ revision: 2, scope: { id: 'second' } });
    await show({ selection: { scopeId: 'second', taskId: 1 } });
    await vi.waitFor(() => expect(engine.views).toHaveLength(2));
    expect(engine.created).toHaveLength(0);
    // It crashed, and its terminals with it.
    engine.lose();
    engine.end(1);
    scope.set({ revision: 3, scope: { id: 'third' } });
    await show({ selection: { scopeId: 'third', taskId: 1 } });
    await vi.waitFor(() => expect(engine.created).toEqual([{ taskId: 1 }]));
  });

  it('does not open one in a window that is not seen, or for a link or a restored panel', async () => {
    const { component, engine, show, hidden, fixture } = setup();
    hidden.set(true);
    await show({ visible: true });
    expect(engine.created).toHaveLength(0);
    await show({ link: { scopeId: 'scope', taskId: 1, runId: handle } });
    hidden.set(false);
    await settle(fixture);
    expect(component.store.error()).toContain('no longer available');
    expect(engine.created).toHaveLength(0);
  });

  it('shows the terminal that a link means, whoever opened it', async () => {
    const { component, engine, show } = setup(terminalRow(1), terminalRow(2, { agent }), terminalRow(3));
    const handled = vi.fn();
    component.linkHandled.subscribe(handled);
    await show({ link: { scopeId: 'scope', taskId: 1, runId: handle }, visible: true });
    expect(component.store.active()).toBe(2);
    await show({ link: { scopeId: 'scope', taskId: 1, terminalId: 3 } });
    expect(component.store.active()).toBe(3);
    expect(handled).toHaveBeenCalledTimes(2);
    expect(engine.created).toHaveLength(0);
  });

  it('hides a quick start and shows a slow one, and then what went wrong', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { engine, show, root, fixture } = setup();
    const list = gate<BackendResult<TaskTerminalList>>();
    Object.assign(engine, { taskTerminalList: () => list.promise, taskTerminalCreate: async () => ({ ok: false, error: { code: 'http', message: 'Shell unavailable' } }) });
    await show({ visible: true });
    vi.advanceTimersByTime(149);
    fixture.detectChanges();
    expect(root.querySelector('.startup-skeleton')).toBeNull();
    vi.advanceTimersByTime(1);
    fixture.detectChanges();
    expect(root.querySelector('.startup-skeleton')?.getAttribute('aria-hidden')).toBe('true');
    expect(root.querySelector('.live-content [role="status"]')?.textContent).toBe('Opening terminal…');
    list.resolve({ ok: true, value: { terminals: [], limit: 16, windowsBuild: null, scripts: [] } });
    vi.useRealTimers();
    await vi.waitFor(async () => { await settle(fixture); expect(root.querySelector('[role="alert"]')?.textContent).toContain('Shell unavailable'); });
    expect(root.querySelector('.startup-skeleton')).toBeNull();
  });

  it('types into the terminal and shows what it prints, while its row changes', async () => {
    const { engine, show, live, surfaces, text, enabled, fixture } = setup(terminalRow(1));
    await show({ visible: true });
    await live();
    expect(enabled()).toBe(true);
    const { terminal } = surfaces[0]!, element = terminal.element;
    terminal.focus();
    terminal.input('ls', true);
    await vi.waitFor(() => expect(text()).toBe('READY> ls'));
    for (let round = 0; round < 5; round++) engine.update(1, { activity: 'node ' + round, status: 'running' });
    await settle(fixture);
    expect(surfaces).toHaveLength(1);
    expect(terminal.element).toBe(element);
    expect(document.activeElement).toBe(terminal.textarea);
    expect(engine.views).toHaveLength(1);
    expect(engine.typed()).toBe('ls');
  });

  it('goes on after a broken connection by itself, without typing anything twice', async () => {
    const { component, engine, show, live, surfaces, text, enabled, fixture } = setup(terminalRow(1));
    await show({ visible: true });
    await live();
    engine.reads = false;
    surfaces[0]!.terminal.input('a', true);
    engine.lose();
    await settle(fixture);
    expect(enabled()).toBe(false);
    engine.reads = true;
    engine.print('later');
    await live();
    expect(engine.views).toHaveLength(2);
    expect(enabled()).toBe(true);
    expect(component.notice()).toBe('');
    await vi.waitFor(() => expect(text()).toBe('READY> later'));
    surfaces[0]!.terminal.input('b', true);
    await vi.waitFor(() => expect(engine.typed()).toBe('ab'));
    // Once is not worth a word. The second time in a row is.
    engine.lose();
    Object.assign(engine, { taskTerminalView: (_scope: string, _shown: unknown, receive: (frame: null) => void) => { queueMicrotask(() => receive(null)); return { send() {}, close() {} }; } });
    await vi.waitFor(() => expect(component.notice()).toContain('Reconnecting'), { timeout: 3000 });
    await show({ visible: false });
  });

  it('keeps what was on screen while it is hidden and goes on from there', async () => {
    const { engine, show, live, surfaces, text } = setup(terminalRow(1), terminalRow(2));
    await show({ visible: true });
    await live();
    await show({ visible: false });
    expect(engine.view()).toBeUndefined();
    engine.print('meanwhile');
    await show({ visible: true });
    await live();
    expect(surfaces).toHaveLength(1);
    expect(engine.views[1]!.shown).toMatchObject({ after: 7, generation: engine.row(1).generation });
    await vi.waitFor(() => expect(text()).toBe('READY> meanwhile'));
  });

  it('gives the keyboard to the tab that was chosen, not to one that only changed', async () => {
    const { component, engine, show, live, surfaces, fixture } = setup(terminalRow(1), terminalRow(2));
    await show({ visible: true });
    await live();
    expect(document.activeElement).toBe(document.body);
    component.selected('2');
    await live(2);
    expect(document.activeElement).toBe(surfaces[1]!.terminal.textarea);
    const outside = document.body.appendChild(document.createElement('input'));
    outside.focus();
    engine.print('news', 2);
    engine.update(2, { status: 'running' });
    await settle(fixture);
    expect(document.activeElement).toBe(outside);
    component.selected('2');
    expect(document.activeElement).toBe(surfaces[1]!.terminal.textarea);
    outside.remove();
  });

  it('shows a program that was started anew, and forgets one that was closed elsewhere', async () => {
    const { component, engine, show, live, surfaces, text, fixture } = setup(terminalRow(1), terminalRow(2));
    await show({ visible: true });
    await live();
    engine.end(1);
    engine.open(terminalRow(1, { generation: '11111111-0000-4000-8000-000000000001' }), 'again');
    await vi.waitFor(async () => { await settle(fixture); expect(engine.view()?.shown.terminalId).toBe(1); });
    await vi.waitFor(() => expect(text()).toBe('again'));
    const dispose = vi.spyOn(surfaces.at(-1)!, 'dispose');
    engine.end(1);
    await vi.waitFor(async () => { await settle(fixture); expect(component.store.active()).toBe(2); });
    expect(dispose).toHaveBeenCalled();
  });

  it('asks before an agent runs a command, and lets the person take over', async () => {
    const asking = terminalRow(1, { status: 'starting', alive: false, agent: { ...agent, state: 'asking', proposal: 'rm -rf build && make' } });
    const { engine, show, live, root, enabled, fixture } = setup(asking);
    const press = async (label: string) => {
      const button = [...root.querySelectorAll('button')].find(button => button.textContent?.trim() === label);
      if (!button) throw new Error('There is no button ' + label);
      button.click();
      await settle(fixture);
    };
    await show({ visible: true });
    await live();
    expect(root.querySelector('ex-agent-terminal-controls')?.textContent).toContain('Conversation #7 wants to run a command');
    expect(root.querySelector('.proposal code')?.textContent).toBe('rm -rf build && make');
    expect(root.querySelector<HTMLElement>('.surface')?.hidden).toBe(true);
    await press('Run command');
    expect(engine.actions.at(-1)).toMatchObject({ type: 'decide', allow: true, generation: asking.generation });
    expect(root.querySelector('.proposal')).toBeNull();
    await vi.waitFor(async () => { await settle(fixture); expect(enabled()).toBe(false); });
    await press('Take over');
    await vi.waitFor(async () => { await settle(fixture); expect(enabled()).toBe(true); });
    expect(root.querySelector('ex-agent-terminal-controls')?.textContent).toContain('You have the keyboard');
    await press('Show the agent and hand back');
    expect(engine.row(1).agent?.keyboard).toBe('agent');
  });

  it('describes tabs by what the engine knows', async () => {
    const service = { port: 4200, host: '::1', protocol: 'https', path: '/app/' } as const;
    const { component, engine, show, fixture } = setup(terminalRow(1), terminalRow(2, { status: 'serving', activity: 'vite', services: [service], unread: true, currentCwd: '/workspace/web' }));
    await show({ visible: true, browserState: { terminalId: 2, busy: true, error: '', url: '' } });
    expect(component.tabs()[0]).toMatchObject({ title: 'bash', status: 'idle', unread: false });
    expect(component.tabs()[0]!.browser).toBeUndefined();
    expect(component.tabs()[1]).toMatchObject({ title: 'vite :4200', status: 'serving', unread: true, port: 4200, url: 'https://[::1]:4200/app/', cwd: '/workspace/web', browser: { busy: true } });
    const copied: TerminalBrowserIntent[] = [];
    component.browserCopyRequested.subscribe(intent => copied.push(intent));
    component.store.active.set(2);
    component.openPort(4200, true);
    component.openPort(9999, true);
    expect(copied).toEqual([{ scopeId: 'scope', taskId: 1, terminalId: 2, port: 4200 }]);
    engine.update(2, { alive: false, status: 'failed', exitCode: 3, services: [], activity: null, command: 'vite' });
    await settle(fixture);
    await vi.waitFor(async () => { await settle(fixture); expect(component.failure()).toEqual({ code: 3, cmd: 'vite' }); });
    expect(component.tabs()[1]!.tip).toContain('exited with 3');
  });

  it('quotes a failure to the conversation that was chosen when the person asked', async () => {
    const { component, engine, show } = setup(terminalRow(1, { status: 'failed', exitCode: 2, command: 'make' }));
    const questions: TerminalQuestion[] = [];
    component.question.subscribe(question => questions.push(question));
    await show({ visible: true, sessionId: 7, askAvailable: true });
    await component.ask();
    expect(questions).toEqual([{ sessionId: 7, scopeId: 'scope', taskId: 1, command: 'make', code: 2, output: 'READY> ' }]);
    const reply = gate<BackendResult<string>>();
    Object.assign(engine, { taskTerminalContext: () => reply.promise });
    const asking = component.ask();
    await show({ sessionId: 8 });
    reply.resolve({ ok: true, value: 'secret' });
    await asking;
    expect(questions).toHaveLength(1);
  });
});
