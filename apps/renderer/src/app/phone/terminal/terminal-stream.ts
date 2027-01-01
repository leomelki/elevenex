import { computed, signal } from '@angular/core';
import {
  TASK_TERMINAL_INPUT_BYTES, taskTerminalFrame, type TaskTerminal, type TaskTerminalFrame,
  type TaskTerminalMessage, type TaskTerminalSize,
} from '@elevenex/shared';
import type { PhoneEngine, PhoneTarget } from '../host/phone-engine';
import { identifies, sameAudience, sameProgram } from './terminal-actions';
import type { RunNotes } from './terminal-memory';

type Drawing = Extract<TaskTerminalFrame, { type: 'output' | 'snapshot' }>;
type Phase = 'connecting' | 'live' | 'paused' | 'disconnected' | 'invalid' | 'closed';

export interface TerminalPaper {
  at: number;
  reset(): void;
  draw(data: Uint8Array, size: TaskTerminalSize, commands?: readonly (readonly [number, number])[]): Promise<void>;
}

interface TerminalOwner {
  current(): boolean;
  row(row: TaskTerminal): void;
  closed(): void;
  stopTyping(): void;
}

interface Pipe {
  readonly socket: WebSocket;
  readonly lifetime: AbortController;
  row?: TaskTerminal;
  control: boolean;
  sequence: number;
  readonly pending: Map<number, number>;
  sentSize?: TaskTerminalSize;
  waiting: number;
  queuedBytes: number;
  confirmed: number;
  deadline?: ReturnType<typeof setTimeout>;
}

const maxFrame = 5 * 1024 * 1024; // The gateway's snapshot limit.
const maxInFlight = 256 * 1024;
const confirmAfter = 32 * 1024; // The engine stops at 128 KiB without a drawn receipt.
const unconfirmed = 'Some keys may have reached this terminal. Check the output before typing again. Nothing was resent.';

/** One immutable selection. Only an xterm write callback advances the resume cursor.
 * The engine grants control before the identifying row and can attach a replacement
 * program even when given a stale generation. Never trust control on its own. */
export class PhoneTerminalStream {
  readonly phase = signal<Phase>('connecting');
  readonly control = signal(false);
  readonly pending = signal(0);
  readonly accepted = signal(false);
  readonly restored = signal(false);
  readonly writable = computed(() => this.phase() === 'live' && this.control() && !this.notes.inputIssue());
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private readonly encoder = new TextEncoder();
  private pipe?: Pipe;
  private size?: TaskTerminalSize;
  private drawing: Promise<void> = Promise.resolve();
  private disposed = false;
  private revision = 0;
  private attempt = 0;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly engine: Pick<PhoneEngine, 'viewer'>,
    private readonly target: PhoneTarget,
    private readonly program: TaskTerminal,
    private readonly runId: string,
    private readonly paper: TerminalPaper,
    private readonly notes: RunNotes,
    private readonly owner: TerminalOwner,
  ) {}

  async connect(): Promise<void> {
    if (this.disposed || this.phase() === 'closed' || this.pipe || !this.owner.current()) return;
    clearTimeout(this.retry);
    const revision = ++this.revision;
    this.phase.set('connecting');
    // A previous write can still complete after we have released its socket.
    await this.drawing;
    if (revision !== this.revision || !this.owner.current()) return;
    const lifetime = new AbortController();
    try {
      const after = this.paper.at;
      const socket = this.engine.viewer(this.target, {
        kind: 'terminal', terminalId: this.program.id, generation: this.program.generation, after,
      }, lifetime.signal);
      const pipe: Pipe = { socket, lifetime, control: false, sequence: 0, pending: new Map(),
        waiting: 0, queuedBytes: 0, confirmed: after };
      this.pipe = pipe;
      const options = { signal: lifetime.signal };
      socket.addEventListener('message', event => this.receive(pipe, event.data), options);
      const lost = () => { if (this.pipe === pipe) this.disconnect('disconnected'); };
      socket.addEventListener('close', lost, options);
      socket.addEventListener('error', lost, options);
      pipe.deadline = setTimeout(lost, 12_000);
    } catch {
      lifetime.abort();
      this.disconnect('disconnected');
    }
  }

  resize(size: TaskTerminalSize): void {
    this.size = size;
    const pipe = this.pipe;
    if (!pipe || !pipe.row?.alive || !this.control() ||
        pipe.sentSize?.cols === size.cols && pipe.sentSize.rows === size.rows) return;
    if (this.send(pipe, { type: 'resize', size })) pipe.sentSize = size;
  }

  /** Only deliberate user input may reclaim focus from a different view. */
  focus(): void {
    const pipe = this.pipe;
    if (!pipe?.row?.alive || pipe.row.agent?.keyboard === 'agent' || this.phase() !== 'live') return;
    if (!this.control()) this.send(pipe, { type: 'focus' });
  }

  /** False means the caller keeps its unsent paste. Never split a bracketed paste across reconnects. */
  input(data: string, seen = this.program): boolean {
    const pipe = this.pipe;
    if (!data || !pipe?.row || !this.writable() || !this.owner.current()) return false;
    // The socket may have notified us before Angular painted the new sharing status.
    if (!sameProgram(pipe.row, seen) || !sameAudience(pipe.row, seen)) {
      this.issue('Sharing changed. Check who can see this terminal. No text was sent.');
      return false;
    }
    const bytes = this.encoder.encode(data).length;
    const pending = [...pipe.pending.values()].reduce((sum, length) => sum + length, 0);
    if (bytes > TASK_TERMINAL_INPUT_BYTES || pending + bytes > maxInFlight ||
        pipe.socket.bufferedAmount > maxInFlight || pipe.pending.size >= 128) {
      this.issue('Input is full. The last keys were not sent. Check the terminal, then continue.');
      return false;
    }
    const sequence = ++pipe.sequence;
    if (!this.send(pipe, { type: 'input', sequence, data })) {
      // The socket may have stopped accepting writes between the last control frame and this key.
      this.issue(unconfirmed);
      return false;
    }
    pipe.pending.set(sequence, bytes);
    this.pending.set(pipe.pending.size);
    this.accepted.set(false);
    if (pipe.pending.size === 1) this.waitForReceipt(pipe);
    return true;
  }

  pause(): void {
    if (!this.disposed && this.phase() !== 'closed') this.disconnect('paused');
  }

  dispose(): void {
    this.disposed = true;
    this.disconnect('closed');
  }

  private send(pipe: Pipe, message: TaskTerminalMessage): boolean {
    if (this.pipe !== pipe || !this.owner.current()) return false;
    if (pipe.socket.readyState === WebSocket.OPEN) {
      try { pipe.socket.send(JSON.stringify(message)); return true; }
      catch { /* End the view. A write that threw is never retried. */ }
    }
    this.disconnect('disconnected');
    return false;
  }

  private receive(pipe: Pipe, data: unknown): void {
    if (this.pipe !== pipe || !this.owner.current()) return;
    try {
      if (!(data instanceof ArrayBuffer) || data.byteLength > maxFrame) throw new Error();
      const frame = taskTerminalFrame(new Uint8Array(data), bytes => this.decoder.decode(bytes));
      switch (frame.type) {
        case 'row': {
          if (!sameProgram(frame.row, this.program) || !identifies(frame.row, this.runId)) {
            return this.end();
          }
          if (!pipe.row) clearTimeout(pipe.deadline);
          else if (!sameAudience(pipe.row, frame.row)) {
            // A new observer can see the screen even if this view kept the keyboard.
            this.owner.stopTyping();
          }
          pipe.row = frame.row;
          if (!frame.row.alive && pipe.pending.size) {
            // An exited PTY discards outstanding writes, so a receipt may never arrive.
            clearTimeout(pipe.deadline);
            pipe.pending.clear();
            this.pending.set(0);
            this.issue('The program ended before all input was confirmed. Nothing was resent.');
          }
          this.attempt = 0;
          this.phase.set('live');
          this.owner.row(frame.row);
          this.updateControl(pipe);
          return;
        }
        case 'control':
          pipe.control = frame.writable;
          this.updateControl(pipe);
          return;
        case 'accepted':
        case 'refused':
          if (!pipe.pending.has(frame.sequence)) throw new Error();
          // Refusals are individual and can arrive before acceptance of earlier input.
          if (frame.type === 'refused') {
            pipe.pending.delete(frame.sequence);
            this.issue(frame.message || 'The terminal refused input. Check who has the keyboard.');
          } else {
            for (const sequence of pipe.pending.keys()) if (sequence <= frame.sequence) pipe.pending.delete(sequence);
            this.accepted.set(!pipe.pending.size);
          }
          this.pending.set(pipe.pending.size);
          clearTimeout(pipe.deadline);
          if (pipe.pending.size) this.waitForReceipt(pipe);
          return;
        case 'closed': return this.end();
        case 'snapshot':
        case 'output':
          if (!pipe.row || pipe.waiting >= 512 || pipe.queuedBytes + data.byteLength > 2 * maxFrame) throw new Error();
          return this.enqueue(pipe, frame, data.byteLength);
      }
    } catch { this.disconnect('invalid'); }
  }

  private enqueue(pipe: Pipe, frame: Drawing, bytes: number): void {
    pipe.waiting++;
    pipe.queuedBytes += bytes;
    this.drawing = this.drawing.then(async () => {
      if (this.pipe !== pipe || !this.owner.current()) return;
      const snapshot = frame.type === 'snapshot';
      const next = frame.at + (snapshot ? 0 : frame.data.length);
      if (!Number.isSafeInteger(next) || (!snapshot && frame.at !== this.paper.at) ||
          (snapshot && frame.at < this.paper.at)) {
        this.disconnect('invalid');
        return;
      }
      if (snapshot) {
        this.paper.reset();
        this.restored.set(true);
      }
      await this.paper.draw(frame.data, frame.size, snapshot ? undefined : frame.commands);
      this.paper.at = next;
      pipe.queuedBytes -= bytes;
      pipe.waiting--;
      if (this.pipe !== pipe || !snapshot && (next === pipe.confirmed || pipe.waiting && next - pipe.confirmed < confirmAfter)) return;
      pipe.confirmed = next;
      this.send(pipe, { type: 'drawn', at: next });
    }).catch(() => {
      // A partial draw cannot serve as a resume point.
      if (this.disposed) return;
      this.paper.reset();
      this.paper.at = 0;
      if (this.pipe === pipe) this.disconnect('invalid');
    });
  }

  private updateControl(pipe: Pipe): void {
    const allowed = !!pipe.row?.alive && pipe.control && pipe.row.agent?.keyboard !== 'agent';
    if (!allowed) {
      pipe.sentSize = undefined;
      if (this.control()) this.owner.stopTyping();
    }
    this.control.set(allowed);
    if (allowed && this.size) this.resize(this.size);
  }

  private issue(message: string): void {
    this.notes.inputIssue.set(message);
    this.owner.stopTyping();
  }

  private waitForReceipt(pipe: Pipe): void {
    pipe.deadline = setTimeout(() => {
      if (pipe === this.pipe) this.disconnect('disconnected');
    }, 12_000);
  }

  private end(): void {
    this.disconnect('closed');
    this.owner.closed();
  }

  private disconnect(phase: Phase): void {
    this.revision++;
    clearTimeout(this.retry);
    const pipe = this.pipe;
    this.pipe = undefined;
    this.phase.set(phase);
    this.control.set(false);
    this.accepted.set(false);
    this.pending.set(0);
    if (pipe) {
      clearTimeout(pipe.deadline);
      pipe.lifetime.abort();
      if (pipe.pending.size) this.notes.inputIssue.set(unconfirmed);
    }
    this.owner.stopTyping();
    if (phase === 'disconnected' && this.owner.current()) {
      const delay = Math.min(15_000, 500 * 2 ** Math.min(this.attempt++, 5));
      this.retry = setTimeout(() => void this.connect(), delay);
    }
  }
}
