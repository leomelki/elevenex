import type { BackendResult, TaskTerminal, TaskTerminalAction, TaskTerminalCreate, TaskTerminalFrame, TaskTerminalList, TaskTerminalMessage, TaskTerminalPreferences, TaskTerminalScript, TaskTerminalShown, TaskTerminalSize, TaskTerminalTarget, TaskTerminalView } from '@elevenex/shared';

type Header = TaskTerminalFrame extends infer Frame ? Frame extends { data: Uint8Array } ? Omit<Frame, 'data'> : Frame : never;
const encoder = new TextEncoder();

/** The bytes that an engine sends for a frame. */
export function encodeTerminalFrame(header: Header, data: Uint8Array = new Uint8Array()): Uint8Array {
  const json = encoder.encode(JSON.stringify(header)), frame = new Uint8Array(4 + json.length + data.length);
  new DataView(frame.buffer).setUint32(0, json.length, true);
  frame.set(json, 4);
  frame.set(data, 4 + json.length);
  return frame;
}

/** A promise that somebody else keeps. */
export function gate<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export const terminalRow = (id: number, changes: Partial<TaskTerminal> = {}): TaskTerminal => ({
  id, terminalId: id, taskId: 1, generation: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`, title: 'bash', activity: null, status: 'idle', alive: true,
  cwd: '/workspace', currentCwd: null, command: null, exitCode: null, services: [], canRerun: false, integration: 'active', unread: false, agent: null, ...changes,
});

/** One view as the engine sees it. */
class View implements TaskTerminalView {
  readonly heard: TaskTerminalMessage[] = [];
  over = false;
  at: number;
  constructor(readonly terminal: Program, readonly shown: TaskTerminalShown, private readonly receive: (frame: Uint8Array | null) => void, private readonly engine: TerminalEngineFixture) { this.at = shown.after; }
  tell(header: Header, data?: Uint8Array): void { if (!this.over) this.receive(encodeTerminalFrame(header, data)); }
  send(message: TaskTerminalMessage): void { if (!this.over) { this.heard.push(message); this.engine.hear(this, message); } }
  close(): void { this.over = true; }
  /** The connection breaks. */
  lose(): void { if (!this.over) { this.over = true; this.receive(null); } }
}
interface Program { row: TaskTerminal; size: TaskTerminalSize; output: Uint8Array }

/**
 * The part of an engine that has terminals, for previews and tests of the real
 * components. Its programs echo what is typed.
 */
export class TerminalEngineFixture {
  private readonly programs = new Map<number, Program>();
  readonly views: View[] = [];
  readonly created: TaskTerminalCreate[] = [];
  readonly actions: TaskTerminalAction[] = [];
  readonly closed: TaskTerminalTarget[] = [];
  scripts: readonly TaskTerminalScript[] = [];
  lists = 0;
  /** Whether what is typed arrives and is echoed at once. */
  reads = true;
  /** Whether a new view reaches its terminal. */
  reachable = true;
  /** Called with the task whenever a list would be different. */
  changed: (task: number) => void = () => {};

  open(row: TaskTerminal, output = 'READY> '): TaskTerminal {
    this.programs.set(row.id, { row, size: { cols: 80, rows: 24 }, output: encoder.encode(output) });
    this.changed(row.taskId);
    return row;
  }
  row(id: number): TaskTerminal { return this.program(id).row; }
  /** The view that shows a terminal now. */
  view(id = 1): View | undefined { return this.views.filter(view => !view.over && view.terminal.row.id === id).at(-1); }
  typed(id = 1): string {
    return this.views.filter(view => view.terminal.row.id === id).flatMap(view => view.heard).map(message => message.type === 'input' ? message.data : '').join('');
  }
  update(id: number, changes: Partial<TaskTerminal>): void {
    const program = this.program(id);
    program.row = { ...program.row, ...changes };
    this.show(program, view => { this.control(view); view.tell({ type: 'row', row: program.row }); });
    this.changed(program.row.taskId);
  }
  print(text: string, id = 1, prompt = false): void {
    const program = this.program(id), data = encoder.encode(text), output = new Uint8Array(program.output.length + data.length);
    output.set(program.output);
    output.set(data, program.output.length);
    program.output = output;
    this.show(program, view => this.flush(view, prompt));
  }
  snapshot(text: string, id = 1): void {
    const program = this.program(id);
    this.show(program, view => {
      view.at = program.output.length;
      view.tell({ type: 'snapshot', at: view.at, size: program.size }, encoder.encode(text));
    });
  }
  /** Every connection breaks. The programs go on. */
  lose(): void { for (const view of [...this.views]) view.lose(); }
  end(id: number): void {
    const program = this.program(id);
    this.programs.delete(id);
    this.show(program, view => view.tell({ type: 'closed' }));
    this.changed(program.row.taskId);
  }

  readonly taskTerminalList = async (_scope: string, taskId: number): Promise<BackendResult<TaskTerminalList>> => {
    this.lists++;
    return { ok: true, value: { terminals: [...this.programs.values()].map(program => program.row).filter(row => row.taskId === taskId), limit: 16, windowsBuild: null, scripts: this.scripts } };
  };
  readonly taskTerminalCreate = async (_scope: string, input: TaskTerminalCreate): Promise<BackendResult<TaskTerminal>> => {
    this.created.push(input);
    const id = Math.max(0, ...this.programs.keys()) + 1;
    return { ok: true, value: this.open(terminalRow(id, { taskId: input.taskId, ...(input.script ? { title: input.script } : {}) })) };
  };
  readonly taskTerminalClose = async (_scope: string, target: TaskTerminalTarget): Promise<BackendResult<{ readonly accepted: true }>> => {
    this.closed.push(target);
    this.end(target.terminalId);
    return { ok: true, value: { accepted: true } };
  };
  readonly taskTerminalAction = async (_scope: string, action: TaskTerminalAction): Promise<BackendResult<{ readonly accepted: true }>> => {
    this.actions.push(action);
    const { row } = this.program(action.terminalId), agent = row.agent;
    switch (action.type) {
      case 'share': this.update(row.id, { agent: { handle: crypto.randomUUID(), sessionId: action.sessionId, state: 'running', keyboard: action.typing ? 'agent' : 'person', shared: true, proposal: null, detail: null } }); break;
      case 'unshare': this.update(row.id, { agent: null }); break;
      case 'take-keyboard': case 'hand-back': if (agent) this.update(row.id, { agent: { ...agent, keyboard: action.type === 'hand-back' ? 'agent' : 'person' } }); break;
      case 'decide':
        if (agent) this.update(row.id, action.allow ? { alive: true, status: 'running', agent: { ...agent, state: 'running', proposal: null } }
          : { status: 'exited', agent: { ...agent, state: 'declined', proposal: null } });
        break;
      case 'interrupt': this.update(row.id, { status: 'idle', services: [], activity: null }); this.print('^C\r\nREADY> ', row.id); break;
      case 'rerun': break;
    }
    this.show(this.program(row.id), view => this.control(view));
    return { ok: true, value: { accepted: true } };
  };
  readonly taskTerminalPreferences = async (): Promise<BackendResult<TaskTerminalPreferences>> => ({ ok: true, value: { profile: null, prediction: 'off' } });
  readonly taskTerminalContext = async (_scope: string, target: TaskTerminalTarget): Promise<BackendResult<string>> =>
    ({ ok: true, value: new TextDecoder().decode(this.program(target.terminalId).output) });
  readonly taskTerminalView = (_scope: string, shown: TaskTerminalShown, receive: (frame: Uint8Array | null) => void): TaskTerminalView => {
    const program = this.program(shown.terminalId), view = new View(program, shown, receive, this);
    this.views.push(view);
    queueMicrotask(() => {
      if (!this.reachable) return view.lose();
      this.control(view);
      view.tell({ type: 'row', row: program.row });
      if (shown.generation !== null && shown.generation !== program.row.generation) {
        view.at = program.output.length;
        view.tell({ type: 'snapshot', at: view.at, size: program.size }, program.output);
      } else this.flush(view, false);
    });
    return view;
  };

  hear(view: View, message: TaskTerminalMessage): void {
    const { terminal } = view;
    if (message.type === 'resize') {
      if (message.size.cols === terminal.size.cols && message.size.rows === terminal.size.rows) return;
      terminal.size = message.size;
      this.show(terminal, view => this.flush(view, false));
    } else if (message.type === 'input' && this.reads) {
      queueMicrotask(() => {
        view.tell({ type: 'accepted', sequence: message.sequence });
        if (terminal.row.alive) this.print(message.data === '\r' ? '\r\nREADY> ' : message.data, terminal.row.id);
      });
    }
  }
  private control(view: View): void {
    const { row } = view.terminal;
    view.tell({ type: 'control', writable: row.alive && row.agent?.keyboard !== 'agent' });
  }
  private flush(view: View, prompt: boolean): void {
    const { output, size } = view.terminal, at = view.at;
    view.at = output.length;
    view.tell({ type: 'output', at, size, commands: [], prompt: prompt ? output.length : null }, output.subarray(at));
  }
  private show(program: Program, tell: (view: View) => void): void {
    for (const view of [...this.views]) if (!view.over && view.terminal === program) tell(view);
  }
  private program(id: number): Program {
    const program = this.programs.get(id);
    if (!program) throw new Error(`There is no terminal ${id}`);
    return program;
  }
}
