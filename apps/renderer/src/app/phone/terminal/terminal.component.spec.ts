import { TestBed } from '@angular/core/testing';
import type { TaskTerminal, TaskTerminalList } from '@elevenex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhoneFixture } from '../../../../preview/phone/phone-fixture';
import { encodeTerminalFrame, gate, terminalRow } from '../../../../preview/terminal-engine-fixture';
import { PHONE_FETCH } from '../host/phone-gateway';
import { PhoneComponent } from '../phone.component';
import { PhoneWorkspace } from '../phone-workspace';
import { TerminalMemory } from './terminal-memory';
import { contextText, operationResult, stillApplies, terminalInventory, visibleText } from './terminal-actions';

const proposal = 'pnpm test\npnpm run build';
const agent = {
  handle: crypto.randomUUID(), sessionId: 101, state: 'asking', keyboard: 'agent', shared: false, proposal, detail: null,
} as const;
const asking = terminalRow(52, { taskId: 11, title: 'Review', status: 'starting', alive: false, agent });
const test = { name: 'test', command: 'pnpm test' };
const initial = { terminals: [asking], limit: 8, windowsBuild: null, scripts: [test] };
const base = '/phone/preview-1/api/desktop-workspace/tasks/11/terminals';

function launch(runId?: string) {
  history.replaceState(null, '', '/tools/11/terminal' + (runId ? '?runId=' + runId : ''));
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
    media, matches: media.includes('reduced-motion'), addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const host = new PhoneFixture();
  const writes: { url: string; method: string | undefined; body: unknown }[] = [];
  const network = {
    list: initial as TaskTerminalList,
    read: vi.fn(async (init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return Response.json(network.list);
    }),
    write: vi.fn(async () => Response.json({ accepted: true })),
  };
  const fetcher: typeof fetch = (path, init) => {
    if (typeof path !== 'string' || !path.includes('/terminals')) return host.fetch(path, init);
    if (init?.method === 'GET') return network.read(init);
    writes.push({ url: path, method: init?.method, body: init?.body && JSON.parse(String(init.body)) });
    return network.write();
  };
  TestBed.configureTestingModule({ providers: [{ provide: PHONE_FETCH, useValue: fetcher }] });
  const app = TestBed.createComponent(PhoneComponent);
  app.detectChanges();
  const element: HTMLElement = app.nativeElement;
  const wait = async (selector: string) => {
    await vi.waitFor(() => {
      app.detectChanges();
      expect(element.querySelector(selector)).toBeTruthy();
    }, { timeout: 5000 });
    return element.querySelector<HTMLElement>(selector)!;
  };
  const click = async (selector: string) => (await wait(selector)).click();
  return { host, app, network, writes, element, wait, click };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

describe('phone terminal on a scoped workspace', () => {
  it('renders the computer grid and fitted output in visible rows without requesting WebGL', async () => {
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const { network, app, click, wait } = launch();
    const row = terminalRow(1, { taskId: 11 });
    network.list = { ...initial, terminals: [row] };
    await wait('[data-focus=terminal-1]');
    const hub = app.debugElement.query(el => el.name === 'ex-phone-shell').injector.get(PhoneWorkspace);
    const sent: unknown[] = [];
    vi.stubGlobal('WebSocket', class extends EventTarget {
      static readonly OPEN = 1;
      readonly readyState = 1;
      send(data: string) { sent.push(JSON.parse(data)); }
    });
    const socket = new WebSocket('wss://preview.invalid');
    const viewer = vi.spyOn(hub.connection.engine, 'viewer').mockReturnValue(socket);
    const frame = (...args: Parameters<typeof encodeTerminalFrame>) =>
      socket.dispatchEvent(new MessageEvent('message', { data: encodeTerminalFrame(...args).buffer }));
    await click('[data-focus=terminal-1]');
    await vi.waitFor(() => expect(viewer).toHaveBeenCalledOnce(), { timeout: 5000 });
    frame({ type: 'control', writable: true });
    frame({ type: 'row', row });
    const encoder = new TextEncoder();
    const first = encoder.encode('pnpm test\r\n\x1b[32m34 tests passed\x1b[0m\r\n');
    const prompt = encoder.encode('~/atlas $ été');
    const output = { type: 'output', commands: [], prompt: null } as const;
    frame({ ...output, at: 0, size: { cols: 120, rows: 40 } }, first);
    // The accessible rows mirror the buffer even when no glyphs are painted.
    const rows = await wait('.xterm-screen .xterm-rows');
    await vi.waitFor(() => expect(rows.textContent).toContain('34 tests passed'));
    frame({ ...output, at: first.length, size: { cols: 32, rows: 8 } }, prompt);
    await vi.waitFor(() => expect(rows.textContent).toContain('~/atlas $ été'));
    expect(rows.textContent).toContain('34 tests passed');
    expect(sent).toContainEqual({ type: 'drawn', at: first.length + prompt.length });
    expect(context.mock.calls.some(([kind]) => kind.startsWith('webgl'))).toBe(false);
  });

  it('never starts a shell automatically and a missing handle never opens a different terminal', async () => {
    const { click, wait, writes, element } = launch(crypto.randomUUID());
    await wait('ex-phone-terminal .ph-empty strong');
    expect(element.textContent).toContain('no longer available');
    expect(element.querySelector('.decision, .xterm')).toBeNull();
    await click('ex-phone-terminal .ph-empty button');
    await click('[data-focus=new-shell]');
    await wait('.confirm h2');
    expect(document.activeElement).toBe(element.querySelector('.confirm h2'));
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }));
    await wait('.workspace:not([hidden]) [data-focus=new-shell]');
    expect(writes).toEqual([]);
    expect(location.pathname).toBe('/tools/11/terminal');
  });

  it('keeps the existing terminal focus key on both screens and chooses an agent handle exactly', async () => {
    const { wait, click, writes } = launch();
    const selector = 'button[data-focus="terminal-52"]';
    await click(selector);
    const current = await wait(selector + '[aria-current=true]');
    expect(current.textContent).toContain(asking.title);
    expect(location.search).toBe('?runId=' + agent.handle);
    expect(writes).toEqual([]);
    current.click();
    await wait(selector + ':not([aria-current])');
    expect(location.search).toBe('');
  });

  it('runs only a reviewed project script, once, and follows the generation returned by the host', async () => {
    const { click, network, wait, writes } = launch();
    const created = terminalRow(2, { taskId: 11 });
    const answer = gate<Response>();
    network.write.mockImplementationOnce(() => answer.promise);
    await click('[data-focus=script-0]');
    expect((await wait('.confirm pre')).textContent).toBe('pnpm test');
    expect(writes).toEqual([]);
    const confirm = await wait('.confirm button:last-child');
    confirm.click(); confirm.click();
    await vi.waitFor(() => expect(writes).toEqual([{ url: base, method: 'POST', body: { script: 'test' } }]));
    answer.resolve(Response.json(created));
    await vi.waitFor(() => expect(location.search).toBe('?runId=' + created.generation));
    expect(network.write).toHaveBeenCalledOnce();
  });

  it('prevents a changed command from inheriting approval and checks the exact agent handle on deep links', async () => {
    const { click, network, writes, wait } = launch(agent.handle);
    expect((await wait('.scroll pre')).textContent).toBe(proposal);
    await click('.decision button[variant=primary]');
    expect((await wait('.confirm pre')).textContent).toBe(proposal);
    network.list = { ...initial, terminals: [{ ...asking, agent: { ...agent, proposal: 'changed' } }] };
    await click('.confirm button:last-child');
    expect((await wait('.message[role=alert]')).textContent).toContain('Nothing was sent');
    expect(writes).toEqual([]);
    await click('.decision button:first-child');
    await click('.confirm button:last-child');
    await vi.waitFor(() => expect(writes).toEqual([{
      url: base + '/52', method: 'POST', body: { type: 'decide', allow: false, generation: asking.generation },
    }]));
  });

  it('checks again before closing and refuses a program swapped under a confirmation', async () => {
    const { click, wait, network, writes } = launch(asking.generation);
    await click('button[aria-label="Terminal controls"]');
    await click('.scroll button.close');
    network.list = { ...initial, terminals: [{ ...asking, generation: crypto.randomUUID() }] };
    await click('.confirm button:last-child');
    await wait('.message[role=alert]');
    expect(writes).toEqual([]);
    expect((await wait('ex-phone-terminal .ph-empty strong')).textContent).toContain('no longer available');
  });

  it('closes the reviewed generation once, even when opened by agent handle', async () => {
    const { click, wait, writes, network } = launch(agent.handle);
    await click('button[aria-label="Terminal controls"]');
    await click('.scroll button.close');
    const confirm = await wait('.confirm button:last-child');
    expect(writes).toEqual([]);
    network.write.mockImplementationOnce(async () => {
      network.list = { ...initial, terminals: [] };
      return Response.json({ accepted: true });
    });
    confirm.click(); confirm.click();
    await wait('[data-focus=new-shell]');
    expect(location.search).toBe('');
    expect(writes).toEqual([{
      url: base + '/52', method: 'POST', body: { type: 'close', generation: asking.generation },
    }]);
  });

  it.each([
    [409, 'stale-terminal', 'review the new run'],
    [400, 'refused', 'Update Elevenex'],
    [503, 'unavailable', 'wasn’t confirmed'],
  ] as const)('never retries a close or falls back to DELETE on %s', async (status, code, message) => {
    const { click, network, wait, writes, element, app } = launch(asking.generation);
    await click('button[aria-label="Terminal controls"]');
    await click('.scroll button.close');
    network.write.mockImplementationOnce(async () => {
      // The rerun wins after the final list read.
      if (status === 409) network.list = { ...initial, terminals: [{ ...asking, generation: crypto.randomUUID() }] };
      return Response.json({ code, message: 'Request refused.' }, { status });
    });
    await click('.confirm button:last-child');
    expect((await wait('.message[role=alert]')).textContent).toContain(message);
    if (status === 409) await wait('ex-phone-terminal .ph-empty strong');
    await click('.message .ph-link:enabled');
    await vi.waitFor(() => {
      app.detectChanges();
      expect(element.querySelector('.message[role=alert]')).toBeNull();
    });
    expect(writes).toEqual([{
      url: base + '/52', method: 'POST', body: { type: 'close', generation: asking.generation },
    }]);
  });

  it('does not deliver pending approval to another task after leaving during preflight', async () => {
    const { click, wait, network, writes } = launch(asking.generation);
    await click('.decision button[variant=primary]');
    const preflight = gate<Response>();
    network.read.mockImplementationOnce(() => preflight.promise);
    await click('.confirm button:last-child');
    await vi.waitFor(() => expect(network.read).toHaveBeenCalledTimes(2));
    const signal = network.read.mock.calls[1]![0]!.signal;
    await click('[data-tab=desk]');
    await wait('ex-phone-desk');
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    preflight.resolve(Response.json(initial));
    await click('[data-tab=tools]');
    await wait('.decision');
    expect(writes).toEqual([]);
  });

  it('cancels a preflight across a blur and refocus, even if the run is otherwise unchanged', async () => {
    const { click, wait, network, writes } = launch(agent.handle);
    await click('.decision button[variant=primary]');
    const preflight = gate<Response>();
    network.read.mockImplementationOnce(() => preflight.promise);
    await click('.confirm button:last-child');
    await vi.waitFor(() => expect(network.read).toHaveBeenCalledTimes(2));
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    preflight.resolve(Response.json(initial));
    expect((await wait('.message[role=alert]')).textContent).toContain('Nothing was sent');
    expect(writes).toEqual([]);
  });

  it('reconciles an unconfirmed shell creation without resubmitting it', async () => {
    const { click, wait, network, writes, element } = launch();
    network.write.mockResolvedValueOnce(Response.json({ unexpected: 'invalid reply' }));
    await click('[data-focus=new-shell]');
    await click('.confirm button:last-child');
    expect((await wait('.message[role=alert]')).textContent).toContain('wasn’t confirmed');
    expect(element.querySelector('[data-focus=new-shell]:disabled')).toBeTruthy();
    expect(writes).toEqual([{ url: base, method: 'POST', body: {} }]);
    await click('.message .ph-link');
    await wait('[data-focus=new-shell]:enabled');
    expect(network.write).toHaveBeenCalledOnce();
  });

  it('keeps unsent paste reviews scoped to the machine, task and generation with a bounded budget', async () => {
    const { wait, app } = launch();
    await wait('[data-focus=new-shell]');
    const hub = app.debugElement.query(el => el.name === 'ex-phone-shell').injector.get(PhoneWorkspace);
    const memory = TestBed.inject(TerminalMemory);
    const original = terminalRow(11, { taskId: 11 });
    const first = memory.task(hub, 11).forRun(original);
    expect(first.save('unfinished')).toBe('');
    expect(memory.task(hub, 12).forRun(original).paste()).toBe('');
    expect(memory.task(hub, 11).forRun({ ...original, generation: crypto.randomUUID() }).paste()).toBe('');
    for (let i = 12; i <= 26; i++) expect(memory.task(hub, i).forRun(terminalRow(i)).save('draft')).toBe('');
    const next = memory.task(hub, 27).forRun(terminalRow(27));
    expect(next.save('one too many')).toContain('16 drafts');
    const task = memory.task(hub, 11);
    expect(task.forRun(original).paste()).toBe('unfinished');
    const replaced = { ...initial, terminals: [{ ...original, generation: crypto.randomUUID() }] };
    task.reconcile(replaced);
    expect(task.endedDrafts(replaced).map(entry => entry.notes.paste())).toEqual(['unfinished']);
    expect(task.endedDrafts({ ...initial, terminals: [original] })).toEqual([]);
    expect(first.save('a'.repeat(65_537))).toContain('64 KiB');
    expect(first.paste()).toBe('unfinished');
    first.save('');
    expect(next.save('fits')).toBe('');
    expect(JSON.stringify(localStorage)).not.toContain('unfinished');
  });

  it('bounds script rows, can find the last script and enforces the machine limit', async () => {
    const { wait, network, element, app } = launch();
    network.list = { ...initial, limit: 1, scripts: Array.from({ length: 1000 }, (_, i) =>
      ({ name: 'script-' + i, command: 'pnpm check ' + i })) };
    const field = await wait('input[type=search]') as HTMLInputElement;
    expect(element.querySelectorAll('[data-focus^=script-]')).toHaveLength(24);
    expect(element.querySelector('[data-focus=new-shell]:disabled')).toBeTruthy();
    field.value = 'script-999';
    field.dispatchEvent(new Event('input'));
    app.detectChanges();
    expect(element.querySelectorAll('[data-focus^=script-]')).toHaveLength(1);
    expect(element.querySelector('[data-focus^=script-]:disabled')?.textContent).toContain('pnpm check 999');
  });
});

describe('terminal data and action boundaries', () => {
  it('rejects ambiguous runs, wrong tasks, malformed context, and a rerun for another terminal', () => {
    expect(() => terminalInventory({ ...initial, terminals: [asking, terminalRow(7, { taskId: 11, generation: agent.handle })] }, 11)).toThrow();
    expect(() => terminalInventory(initial, 15)).toThrow();
    expect(() => terminalInventory({ ...initial, scripts: [test, test] }, 11)).toThrow();
    expect(() => contextText({ text: 'a'.repeat(65_537) })).toThrow();
    expect(() => operationResult(terminalRow(2, { taskId: 11 }), {
      type: 'act', row: asking, operation: { type: 'rerun' },
    }, 11)).toThrow();
    expect(visibleText('\x1b[31m\u202edef')).toBe('\\u{1b}[31m\\u{202e}def');
  });

  it('rechecks every action against the actual capabilities, script and current sharing target', () => {
    const run = terminalRow(5, { taskId: 11 });
    const list = (row: TaskTerminal) => ({ ...initial, terminals: [row] });
    expect(stillApplies({ type: 'create', script: test }, { ...initial, scripts: [{ ...test, command: 'replaced' }] })).toBe(false);
    expect(stillApplies({ type: 'act', row: run, operation: { type: 'rerun' } }, list(run))).toBe(false);
    const shared = { ...run, agent: { ...agent, shared: true, state: 'running' as const } };
    expect(stillApplies({ type: 'act', row: shared, operation: { type: 'take-keyboard' } }, list(shared))).toBe(true);
    expect(stillApplies({ type: 'act', row: shared, operation: { type: 'hand-back' } }, list(shared))).toBe(false);
    expect(stillApplies({ type: 'act', row: shared, operation: { type: 'unshare' } },
      list({ ...shared, agent: { ...shared.agent, sessionId: 12 } }))).toBe(false);
  });
});
