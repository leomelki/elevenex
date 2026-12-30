import { TASK_TERMINAL_INPUT_BYTES, taskTerminalFrame, type ElevenexBridge, type TaskTerminal, type TaskTerminalShown, type TaskTerminalSize, type TaskTerminalView } from '@elevenex/shared';
import type { TerminalSurface } from './terminal-surface';

/** What the engine takes before the program has to read it. */
const MOST_INPUT = 1024 * 1024;
/** No character of UTF-16 needs more than three bytes in UTF-8. */
const TEXT_PART = Math.floor(TASK_TERMINAL_INPUT_BYTES / 3);
/** The engine stops after 128 KiB that nobody confirmed. */
const CONFIRM_AFTER = 32 * 1024;

export interface TerminalConnectionOwner {
  row(row: TaskTerminal): void;
  /** Whether typing reaches the program. */
  writable(writable: boolean): void;
  /** Something the person should know, and may ignore. */
  notice(message: string): void;
  /** It shows nothing new from here on. `lost` if the terminal itself may go on. */
  ended(lost: boolean): void;
}

/**
 * The live view of one terminal: what the engine sends is drawn in order, what
 * is typed goes out at once. Ending it never ends the program.
 */
export class TerminalConnection {
  private readonly view: TaskTerminalView;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private drawing: Promise<void> = Promise.resolve();
  /** Pieces of output that wait to be drawn. */
  private waiting = 0;
  private confirmed: number;
  private sequence = 0;
  /** Input that the program's terminal does not have yet: its number and size. */
  private readonly unaccepted: { readonly sequence: number; readonly bytes: number }[] = [];
  private generation: string | null;
  private canType = false;
  private asked?: TaskTerminalSize;
  private over = false;

  constructor(bridge: ElevenexBridge, scopeId: string, shown: TaskTerminalShown,
    private readonly surface: TerminalSurface, private readonly owner: TerminalConnectionOwner) {
    this.generation = shown.generation;
    this.confirmed = shown.after;
    this.view = bridge.taskTerminalView(scopeId, shown, bytes => this.receive(bytes));
  }

  /** Everything received so far is on screen. */
  settled(): Promise<void> { return this.drawing; }
  get writable(): boolean { return this.canType && !this.over; }

  /** False if nothing was sent. */
  input(data: string, binary = false): boolean {
    if (!this.writable || !data) return false;
    const part = binary ? TASK_TERMINAL_INPUT_BYTES : TEXT_PART;
    const bytes = binary ? data.length : this.encoder.encode(data).length;
    if (this.unaccepted.reduce((sum, input) => sum + input.bytes, bytes) > MOST_INPUT) {
      this.owner.notice('This is too much to paste at once. Paste at most 1 MB.');
      return false;
    }
    for (let start = 0; start < data.length;) {
      let end = Math.min(data.length, start + part);
      if (!binary && end < data.length && /[\uDC00-\uDFFF]/.test(data.charAt(end))) end--;
      const piece = data.slice(start, end);
      this.unaccepted.push({ sequence: ++this.sequence, bytes: binary ? piece.length : this.encoder.encode(piece).length });
      this.view.send({ type: 'input', sequence: this.sequence, data: piece, ...(binary ? { binary: true as const } : {}) });
      start = end;
    }
    return true;
  }

  /** Ask for a size. The screen follows once the engine says that it changed. */
  resize(size: TaskTerminalSize): void {
    if (this.over || this.asked?.cols === size.cols && this.asked.rows === size.rows) return;
    this.asked = size;
    this.view.send({ type: 'resize', size });
  }
  /** The person turned to this view, so its size counts now. */
  focus(): void {
    if (this.over || this.canType) return;
    this.view.send({ type: 'focus' });
    if (this.asked) this.view.send({ type: 'resize', size: this.asked });
  }

  dispose(): void {
    if (this.over) return;
    this.over = true;
    this.canType = false;
    this.surface.localEcho.suspend();
    this.view.close();
  }

  private receive(bytes: Uint8Array | null): void {
    if (this.over) return;
    if (!bytes) return this.end(true);
    try {
      const frame = taskTerminalFrame(bytes, json => this.decoder.decode(json));
      switch (frame.type) {
        case 'control':
          this.canType = frame.writable;
          return this.owner.writable(frame.writable);
        case 'accepted': return this.taken(frame.sequence);
        case 'refused':
          this.taken(frame.sequence);
          this.surface.localEcho.suspend();
          return this.owner.notice(frame.message);
        case 'closed': return this.end(false);
        case 'row':
          // One that has ended comes after its last output, on screen as well.
          return this.enqueue(() => { this.generation = frame.row.generation; this.owner.row(frame.row); });
        case 'snapshot':
          return this.enqueue(async () => {
            this.surface.reset();
            await this.surface.draw(frame.data, frame.size);
            this.drawn(frame.at, true);
          });
        case 'output': {
          // Causality counts at arrival, not when the drawing before it is done.
          const { inputRevision } = this.surface.localEcho, idle = !this.unaccepted.length;
          this.waiting++;
          return this.enqueue(async () => {
            this.waiting--;
            if (frame.at !== this.surface.at) throw new Error('Output is missing');
            await this.surface.draw(frame.data, frame.size, frame.commands);
            this.drawn(frame.at + frame.data.length, false);
            this.surface.localEcho.reconcile(frame.prompt ?? undefined, inputRevision, idle, frame.data.length > 0);
          });
        }
      }
    } catch { this.end(true); }
  }

  private enqueue(work: () => void | Promise<void>): void {
    this.drawing = this.drawing.then(() => this.over ? undefined : work()).catch(() => this.end(true));
  }

  private drawn(at: number, snapshot: boolean): void {
    this.surface.at = at;
    this.surface.generation = this.generation;
    if (this.over || !snapshot && this.waiting && at - this.confirmed < CONFIRM_AFTER) return;
    if (at === this.confirmed && !snapshot) return;
    this.confirmed = at;
    this.view.send({ type: 'drawn', at });
  }

  private taken(sequence: number): void {
    while (this.unaccepted[0] && this.unaccepted[0].sequence <= sequence) this.unaccepted.shift();
  }

  private end(lost: boolean): void {
    if (this.over) return;
    this.dispose();
    this.owner.ended(lost);
  }
}
