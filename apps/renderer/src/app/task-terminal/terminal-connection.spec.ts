import type { ElevenexBridge, TaskTerminal, TaskTerminalMessage } from '@elevenex/shared';
import { TerminalEngineFixture, terminalRow } from '../../../preview/terminal-engine-fixture';
import { TerminalConnection } from './terminal-connection';
import type { TerminalSurface } from './terminal-surface';

/** Remembers what it was told to draw. `hold` makes drawing slow. */
class Paper {
  at = 0;
  generation: string | null = null;
  text = '';
  size = '';
  resets = 0;
  hold?: Promise<void>;
  prompts: { prompt?: number; revision: number; idle: boolean }[] = [];
  localEcho = {
    inputRevision: 0, suspend: vi.fn(),
    reconcile: (prompt: number | undefined, revision: number, idle: boolean) => { this.prompts.push({ prompt, revision, idle }); },
  };
  async draw(data: Uint8Array, size: { cols: number; rows: number }): Promise<void> {
    await this.hold;
    this.text += new TextDecoder().decode(data);
    this.size = `${size.cols}x${size.rows}`;
  }
  reset(): void { this.text = ''; this.at = 0; this.resets++; }
}

function setup(output = 'READY> ') {
  const engine = new TerminalEngineFixture(), paper = new Paper(), rows: TaskTerminal[] = [], notices: string[] = [], ended: boolean[] = [];
  engine.open(terminalRow(1), output);
  const connect = () => new TerminalConnection(engine as unknown as ElevenexBridge, 'scope', { taskId: 1, terminalId: 1, generation: paper.generation, after: paper.at },
    paper as unknown as TerminalSurface, { row: row => rows.push(row), writable: () => {}, notice: message => notices.push(message), ended: lost => ended.push(lost) });
  const heard = (type: TaskTerminalMessage['type']) => engine.views.at(-1)!.heard.filter(message => message.type === type);
  return { engine, paper, rows, notices, ended, connect, heard };
}
const settle = async (connection: TerminalConnection) => { for (let pass = 0; pass < 5; pass++) { await Promise.resolve(); await connection.settled(); } };

describe('The live view of a terminal', () => {
  it('goes on where the last one stopped, without losing or repeating a byte', async () => {
    const { engine, paper, connect, ended } = setup();
    const first = connect();
    await settle(first);
    engine.print('é one');
    await settle(first);
    expect(paper.text).toBe('READY> é one');
    engine.lose();
    expect(ended).toEqual([true]);
    engine.print(' two');
    const second = connect();
    await settle(second);
    expect(paper.text).toBe('READY> é one two');
    expect(engine.views[1]!.shown).toMatchObject({ generation: engine.row(1).generation, after: 13 });
    expect(paper.resets).toBe(0);
  });

  it('confirms only what is on screen, and all of it in the end', async () => {
    const { engine, paper, connect, heard } = setup('');
    const connection = connect();
    let draw!: () => void;
    paper.hold = new Promise(resolve => { draw = resolve; });
    engine.print('one');
    engine.print('two');
    await Promise.resolve();
    expect(heard('drawn')).toEqual([]);
    draw();
    await settle(connection);
    expect(heard('drawn').at(-1)).toEqual({ type: 'drawn', at: 6 });
    engine.snapshot('fresh');
    await settle(connection);
    expect(paper).toMatchObject({ text: 'fresh', resets: 1, at: 6 });
    expect(heard('drawn').at(-1)).toEqual({ type: 'drawn', at: 6 });
    expect(heard('drawn').length).toBeGreaterThan(1);
  });

  it('draws what had arrived when it was closed at most once', async () => {
    const { engine, paper, connect } = setup('');
    const first = connect();
    await settle(first);
    let draw!: () => void;
    paper.hold = new Promise(resolve => { draw = resolve; });
    engine.print('drawing ');
    await Promise.resolve();
    engine.print('waiting ');
    first.dispose();
    draw();
    await first.settled();
    const second = connect();
    await settle(second);
    expect(paper.text).toBe('drawing waiting ');
  });

  it('tells that a program has ended after its last output', async () => {
    const { engine, paper, rows, connect } = setup('');
    const connection = connect();
    await settle(connection);
    let draw!: () => void;
    paper.hold = new Promise(resolve => { draw = resolve; });
    engine.print('bye');
    engine.update(1, { alive: false, exitCode: 0, status: 'exited' });
    await Promise.resolve();
    expect(rows.at(-1)!.alive).toBe(true);
    draw();
    await settle(connection);
    expect(rows.at(-1)!.alive).toBe(false);
    expect(paper.text).toBe('bye');
  });

  it('sends what is typed at once, in order, and a paste in parts that keep characters whole', async () => {
    const { engine, connect, heard, notices } = setup();
    engine.reads = false;
    const connection = connect();
    expect(connection.input('too early')).toBe(false);
    await settle(connection);
    expect(connection.input('a')).toBe(true);
    expect(connection.input('\x00\xff', true)).toBe(true);
    const paste = '👩🏽‍💻日本é'.repeat(6000);
    expect(connection.input(paste)).toBe(true);
    const inputs = heard('input') as Extract<TaskTerminalMessage, { type: 'input' }>[];
    expect(inputs.map(input => input.sequence)).toEqual(inputs.map((_input, index) => index + 1));
    expect(inputs[1]).toMatchObject({ data: '\x00\xff', binary: true });
    expect(inputs.slice(2).map(input => input.data).join('')).toBe(paste);
    expect(inputs.every(input => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(input.data) && new TextEncoder().encode(input.data).length <= 65536)).toBe(true);
    expect(connection.input('x'.repeat(1024 * 1024))).toBe(false);
    expect(notices[0]).toContain('too much');
    // Once the program has read it there is room again.
    engine.view()!.tell({ type: 'accepted', sequence: inputs.length });
    expect(connection.input('x'.repeat(1024 * 1024))).toBe(true);
  });

  it('trusts a prompt only if nothing was typed ahead of it', async () => {
    const { engine, paper, connect } = setup('');
    engine.reads = false;
    const connection = connect();
    await settle(connection);
    engine.print('> ', 1, true);
    await settle(connection);
    expect(paper.prompts.at(-1)).toEqual({ prompt: 2, revision: 0, idle: true });
    connection.input('x');
    paper.localEcho.inputRevision = 1;
    engine.print('> ', 1, true);
    await settle(connection);
    expect(paper.prompts.at(-1)).toEqual({ prompt: 4, revision: 1, idle: false });
  });

  it('asks for a size once, and again when the person comes back to this view', async () => {
    const { engine, paper, connect, heard } = setup();
    const connection = connect();
    connection.resize({ cols: 90, rows: 20 });
    connection.resize({ cols: 90, rows: 20 });
    await settle(connection);
    expect(heard('resize')).toHaveLength(1);
    expect(paper.size).toBe('90x20');
    connection.focus();
    expect(heard('focus')).toEqual([]);
    engine.view()!.tell({ type: 'control', writable: false });
    connection.focus();
    expect(heard('focus')).toHaveLength(1);
    expect(heard('resize')).toHaveLength(2);
  });

  it('ends when the engine says something it does not understand', async () => {
    for (const bad of [new Uint8Array(2), new TextEncoder().encode('....{}')]) {
      const { engine, connect, ended } = setup();
      const receive = vi.fn<(frame: Uint8Array | null) => void>(), show = engine.taskTerminalView;
      Object.assign(engine, { taskTerminalView: (...args: Parameters<typeof show>) => { receive.mockImplementation(args[2]); return show(...args); } });
      const connection = connect();
      await settle(connection);
      receive(bad);
      expect(ended).toEqual([true]);
      expect(connection.input('x')).toBe(false);
      expect(engine.view()).toBeUndefined();
    }
  });

  it('shows why input was refused, and that a terminal was closed', async () => {
    const { engine, connect, notices, ended } = setup();
    engine.reads = false;
    const connection = connect();
    await settle(connection);
    connection.input('x');
    engine.view()!.tell({ type: 'refused', sequence: 1, code: 'agent-typing', message: 'An agent has the keyboard. Take over to type.' });
    expect(notices).toEqual(['An agent has the keyboard. Take over to type.']);
    engine.end(1);
    expect(ended).toEqual([false]);
  });
});
