import type { PhoneViewer } from '../host/phone-engine';
import type { TaskTerminalMessage } from '@elevenex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeTerminalFrame, gate, terminalRow } from '../../../../preview/terminal-engine-fixture';
import { RunNotes } from './terminal-memory';
import { PhoneTerminalStream } from './terminal-stream';

class TestSocket extends EventTarget {
  static readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: TaskTerminalMessage[] = [];
  send(json: string): void { this.sent.push(JSON.parse(json)); }
  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent('close'));
  }
  tell(...args: Parameters<typeof encodeTerminalFrame>): void {
    this.dispatchEvent(new MessageEvent('message', { data: encodeTerminalFrame(...args).buffer }));
  }
}

const size = { cols: 40, rows: 14 };
const program = terminalRow(5);
const encoder = new TextEncoder();
const streams: PhoneTerminalStream[] = [];

async function setup() {
  const sockets: TestSocket[] = [], views: PhoneViewer[] = [];
  const notes = new RunNotes(), text: string[] = [];
  vi.stubGlobal('WebSocket', class extends TestSocket {
    constructor() { super(); sockets.push(this); }
  });
  const owner = { row: vi.fn(), stopTyping: vi.fn(), closed: vi.fn(), current: vi.fn(() => true) };
  const display = {
    at: 0,
    reset: vi.fn(() => { text.length = 0; }),
    draw: vi.fn(async (bytes: Uint8Array) => { text.push(new TextDecoder().decode(bytes)); }),
  };
  const stream = new PhoneTerminalStream({
    viewer: (_target, view, signal) => {
      views.push(view);
      const socket = new WebSocket('wss://preview.invalid');
      signal.addEventListener('abort', () => socket.close(), { once: true });
      return socket;
    },
  }, { scopeId: 'lease', taskId: program.taskId }, program, program.generation, display, notes, owner);
  streams.push(stream);
  await stream.connect();
  const socket = sockets[0]!;
  const ready = (s = socket) => { s.tell({ type: 'control', writable: true }); s.tell({ type: 'row', row: program }); };
  const print = (at: number, data: string, s = socket) =>
    s.tell({ type: 'output', at, size, commands: [], prompt: null }, encoder.encode(data));
  return { stream, socket, ready, notes, owner, sockets, views, display, print, text };
}

afterEach(() => {
  for (const stream of streams.splice(0)) stream.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('phone terminal viewer', () => {
  it('gates input and resize on both the exact run and control, even on focus changes', async () => {
    const { socket, stream, owner } = await setup();
    stream.resize(size);
    socket.tell({ type: 'control', writable: true });
    expect(stream.input('wrong')).toBe(false);
    expect(socket.sent).toEqual([]);
    socket.tell({ type: 'row', row: program });
    stream.resize(size);
    stream.resize({ ...size, rows: 8 });
    expect(socket.sent).toEqual([{ type: 'resize', size }, { type: 'resize', size: { ...size, rows: 8 } }]);
    expect(stream.input('a')).toBe(true);
    socket.tell({ type: 'control', writable: false });
    expect(owner.stopTyping).toHaveBeenCalledOnce();
    expect(stream.input('missed')).toBe(false);
    stream.focus();
    expect(socket.sent.at(-1)).toEqual({ type: 'focus' });
    expect(stream.input('missed')).toBe(false);
    socket.tell({ type: 'control', writable: true });
    expect(socket.sent.at(-1)).toEqual({ type: 'resize', size: { ...size, rows: 8 } });
    owner.current.mockReturnValue(false);
    expect(stream.input('wrong task')).toBe(false);
    expect(socket.sent.filter(item => item.type === 'input')).toEqual([{ type: 'input', sequence: 1, data: 'a' }]);
  });

  for (const row of [terminalRow(2), terminalRow(5, { taskId: 7 }), terminalRow(5, { generation: crypto.randomUUID() })]) {
    it('retires the view on a replaced task, terminal or generation', async () => {
      const { stream, socket, owner, display } = await setup();
      socket.tell({ type: 'control', writable: true });
      socket.tell({ type: 'row', row });
      socket.tell({ type: 'snapshot', at: 0, size }, encoder.encode('wrong run'));
      expect(stream.input('unsafe')).toBe(false);
      expect(stream.phase()).toBe('closed');
      expect(owner.closed).toHaveBeenCalledOnce();
      expect(display.draw).not.toHaveBeenCalled();
      expect(socket.readyState).toBe(3);
    });
  }

  it('waits for real draws before receipts, confirms a snapshot at the same offset and resumes bytes', async () => {
    const { ready, stream, socket, sockets, display, views, print, text } = await setup();
    ready();
    const held = gate<void>();
    display.draw.mockImplementationOnce(async bytes => { await held.promise; text.push(new TextDecoder().decode(bytes)); });
    print(0, 'été');
    print(5, '?');
    await Promise.resolve();
    expect(socket.sent).toEqual([]);
    held.resolve();
    await vi.waitFor(() => expect(socket.sent).toEqual([{ type: 'drawn', at: 6 }]));
    socket.tell({ type: 'snapshot', at: 6, size }, encoder.encode('new'));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    expect(display.reset).toHaveBeenCalledOnce();
    expect(text).toEqual(['new']);
    stream.pause();
    await stream.connect();
    expect(views[1]).toEqual({ kind: 'terminal', generation: program.generation, terminalId: program.id, after: 6 });
    ready(sockets[1]);
    print(6, ' after', sockets[1]);
    await vi.waitFor(() => expect(text).toEqual(['new', ' after']));
    expect(sockets[1]!.sent).toEqual([{ type: 'drawn', at: 12 }]);
  });

  it('resumes behind a pending write and drops queued and late messages from the old viewer', async () => {
    const { ready, stream, socket, display, views, print, text } = await setup();
    ready();
    const gate1 = gate<void>();
    display.draw.mockImplementationOnce(async () => { await gate1.promise; text.push('first'); });
    print(0, 'first'); print(5, 'queued');
    await Promise.resolve();
    stream.pause();
    socket.tell({ type: 'closed' });
    const resume = stream.connect();
    expect(views).toHaveLength(1);
    gate1.resolve();
    await resume;
    expect(views.at(-1)).toMatchObject({ after: 5 });
    expect(socket.sent).toEqual([]);
    expect(text).toEqual(['first']);
  });

  it('never retries pending input after a broken connection or forgotten receipt', async () => {
    vi.useFakeTimers();
    const { ready, stream, sockets, notes, socket } = await setup();
    ready();
    expect(stream.input('sensitive')).toBe(true);
    expect(stream.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(12_501);
    expect(socket.readyState).toBe(3);
    expect(notes.inputIssue()).toContain('Nothing was resent');
    expect(notes.inputIssue()).not.toContain('sensitive');
    const fresh = sockets.at(-1)!;
    ready(fresh);
    expect(stream.input('too soon')).toBe(false);
    expect(fresh.sent).toEqual([]);
    notes.inputIssue.set('');
    expect(stream.input('b')).toBe(true);
    expect(fresh.sent).toEqual([{ type: 'input', sequence: 1, data: 'b' }]);
    fresh.tell({ type: 'accepted', sequence: 1 });
    expect(stream.pending()).toBe(0);
    expect(stream.accepted()).toBe(true);
    stream.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(2);
  });

  it('handles individual refusals before earlier cumulative accepts and limits unacknowledged input', async () => {
    const { ready, stream, socket, notes } = await setup();
    ready();
    for (const char of 'abc') stream.input(char);
    socket.tell({ type: 'refused', code: 'not-writable', message: 'Not now', sequence: 3 });
    expect(stream.pending()).toBe(2);
    expect(notes.inputIssue()).toBe('Not now');
    socket.tell({ type: 'accepted', sequence: 2 });
    expect(stream.pending()).toBe(0);
    expect(stream.input('d')).toBe(false);
    notes.inputIssue.set('');
    socket.bufferedAmount = 512 * 1024;
    expect(stream.input('d')).toBe(false);
    expect(socket.sent).toHaveLength(3);
    expect(notes.inputIssue()).toContain('not sent');
  });

  it('ends a typing gesture if another conversation starts watching a shared screen', async () => {
    const { ready, socket, owner, stream, notes } = await setup();
    ready();
    const shared = { ...program, agent: {
      handle: crypto.randomUUID(), sessionId: 7, state: 'running', keyboard: 'person',
      shared: true, proposal: null, detail: null,
    } } as const;
    socket.tell({ type: 'row', row: shared });
    expect(owner.stopTyping).toHaveBeenCalledOnce();
    expect(stream.writable()).toBe(true);
    expect(stream.input('private paste', program)).toBe(false);
    expect(notes.inputIssue()).toContain('Sharing changed');
    expect(socket.sent).toEqual([]);
    notes.inputIssue.set('');
    expect(stream.input('reviewed', shared)).toBe(true);
    expect(socket.sent).toEqual([{ type: 'input', sequence: 1, data: 'reviewed' }]);
  });

  it('records an uncertain send if the socket closes between a control frame and a key', async () => {
    const { ready, socket, stream, notes } = await setup();
    ready();
    socket.readyState = 2;
    expect(stream.input('x')).toBe(false);
    expect(notes.inputIssue()).toContain('Nothing was resent');
    expect(socket.sent).toEqual([]);
    expect(stream.phase()).toBe('disconnected');
  });

  it('stops waiting for receipts on exit while leaving the final frame available', async () => {
    vi.useFakeTimers();
    const { ready, stream, socket, notes, views } = await setup();
    ready();
    stream.input('x');
    socket.tell({ type: 'row', row: { ...program, alive: false, status: 'exited' } });
    expect(stream.writable()).toBe(false);
    expect(notes.inputIssue()).toContain('program ended');
    expect(stream.pending()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(views).toHaveLength(1);
  });

  it('confirms long output within the engine window while bounding the input backlog', async () => {
    const { ready, stream, socket, print } = await setup();
    ready();
    for (let i = 0; i < 16; i++) print(i * 8192, 'x'.repeat(8192));
    await vi.waitFor(() => expect(socket.sent.filter(item => item.type === 'drawn').map(item => item.at))
      .toEqual([32768, 65536, 98304, 131072]));
    for (let i = 0; i < 128; i++) expect(stream.input('x')).toBe(true);
    expect(stream.input('over')).toBe(false);
    expect(socket.sent.filter(item => item.type === 'input')).toHaveLength(128);
  });

  it('stops cleanly on malformed frames, holes, impossible acknowledgements and a final close', async () => {
    const bad = await setup();
    bad.socket.dispatchEvent(new MessageEvent('message', { data: 'plain string' }));
    expect(bad.stream.phase()).toBe('invalid');
    const gap = await setup();
    gap.ready();
    gap.print(9, 'gap');
    await vi.waitFor(() => expect(gap.stream.phase()).toBe('invalid'));
    expect(gap.display.draw).not.toHaveBeenCalled();
    const receipt = await setup();
    receipt.ready();
    receipt.socket.tell({ type: 'accepted', sequence: 9 });
    expect(receipt.stream.phase()).toBe('invalid');
    const gone = await setup();
    gone.ready();
    gone.socket.tell({ type: 'closed' });
    await gone.stream.connect();
    expect(gone.views).toHaveLength(1);
    expect(gone.stream.input('x')).toBe(false);
    expect(gone.owner.closed).toHaveBeenCalledOnce();
  });
});
