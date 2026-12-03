import {
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { TaskTerminalAgent } from '@elevenex/shared';
import type { DesktopTerminalStream } from '../desktop-terminal-stream.js';
import type { UserPtyManager } from '../user-pty-manager.service.js';
import type { TerminalJournal, TerminalReceipt } from './terminal-journal.js';
import type { terminalProgram } from './terminal-launch-spec.js';

export interface TerminalPermission {
  mode: 'plan' | 'request' | 'launch';
  identity: string;
}
export interface TerminalReadOptions {
  cursor?: number;
  view?: 'output' | 'tail' | 'screen';
  waitFor?: 'change' | 'exit';
  waitMs: number;
  maxChars: number;
  settleMs?: number;
}
export class AgentTerminalRun {
  readonly terminal: string;
  readonly sessionId: number;
  readonly taskId: number;
  state: TaskTerminalAgent['state'];
  control: TaskTerminalAgent['control'] = 'command';
  detail?: string;
  viewed = false;
  private epoch = 0;
  private explicitInput = false;
  private readonly writes = new Map<
    string,
    { hash: string; cursor: number; accepted: boolean }
  >();
  private readonly waiters = new Set<() => void>();
  private writeTail = Promise.resolve();
  private queuedWrites = 0;
  private queuedBytes = 0;
  private subscription?: () => void;
  private startWork?: Promise<void>;
  private stopWork?: Promise<void>;
  private stopping = false;
  private expiry?: NodeJS.Timeout;
  private stream?: DesktopTerminalStream;
  private readonly fence: number;

  constructor(
    receipt: Pick<TerminalReceipt, 'runId' | 'sessionId' | 'taskId' | 'state'>,
    readonly id: number,
    readonly title: string,
    readonly cwd: string,
    readonly program: ReturnType<typeof terminalProgram>,
    private readonly ptys: UserPtyManager,
    private readonly journal: TerminalJournal,
    private readonly initial: TerminalPermission,
    private readonly check: () => Promise<TerminalPermission>,
    readonly shared = false,
  ) {
    this.terminal = receipt.runId;
    this.taskId = receipt.taskId;
    this.sessionId = receipt.sessionId;
    this.state = receipt.state;
    this.fence = ptys.getGeneration(id);
    this.expiry = setTimeout(() => this.expire(), 10 * 60_000);
    this.expiry.unref();
  }

  get ended(): boolean {
    return ['stopped', 'exited', 'failed_to_start', 'outcome_unknown'].includes(
      this.state,
    );
  }
  metadata(): TaskTerminalAgent {
    return {
      ...(this.shared ? { shared: true as const } : {}),
      runId: this.terminal,
      sessionId: this.sessionId,
      state: this.state,
      control: this.control,
      ...(this.detail ? { detail: this.detail } : {}),
      ...(this.state === 'exited'
        ? { exitCode: this.stream?.termination?.code ?? null }
        : {}),
      ...(this.state === 'pending_approval'
        ? {
            proposal: {
              command: this.program.display,
              cwd: this.cwd,
              shell: this.program.shell,
            },
          }
        : {}),
    };
  }
  summary() {
    return {
      terminal: this.terminal,
      taskId: this.taskId,
      title: this.title,
      state: this.state,
      control: this.control,
      ...(this.detail ? { detail: this.detail } : {}),
      ...(this.stream?.services.services.length
        ? { ports: this.stream.services.services.map((item) => item.port) }
        : {}),
      ...(this.state === 'exited'
        ? {
            exitCode: this.stream?.termination?.code ?? null,
            signal: this.stream?.termination?.signal,
          }
        : {}),
    };
  }
  private wake(): void {
    for (const wake of this.waiters) wake();
  }
  private transition(state: TaskTerminalAgent['state']): void {
    this.state = state;
    if (!this.shared)
      this.journal.finish(
        this.terminal,
        state,
        state === 'exited' ? (this.stream?.termination?.code ?? null) : null,
      );
    this.wake();
    this.stream?.changed();
  }
  private expire(): void {
    if (this.state === 'pending_approval') {
      this.detail = 'The terminal request expired before approval.';
      this.transition('stopped');
    }
  }
  private async permission() {
    const current = await this.check();
    if (current.mode === 'plan' || current.identity !== this.initial.identity)
      throw new ForbiddenException(
        'Session permissions changed. Request a new terminal.',
      );
    return current;
  }
  async start(approved: boolean, interactive: boolean): Promise<void> {
    if (this.startWork) return this.startWork;
    if (this.state !== 'pending_approval' || this.stopping)
      throw new ConflictException('This terminal request has ended.');
    clearTimeout(this.expiry);
    this.transition('starting');
    this.startWork = this.spawn(approved, interactive);
    return this.startWork;
  }
  private async spawn(approved: boolean, interactive: boolean) {
    const beforeSpawn = async () => {
      const current = await this.permission();
      if (
        (!approved && current.mode !== 'launch') ||
        this.stopping ||
        this.state !== 'starting'
      )
        throw new ConflictException(
          'The terminal launch is no longer authorized.',
        );
    };
    try {
      await beforeSpawn();
      await this.journal.authorizeSpawn(this.terminal);
      this.explicitInput = approved && interactive;
      this.control = interactive ? 'agent' : 'command';
      await this.ptys.spawnDesktop(
        this.id,
        this.cwd,
        this.program.file,
        {
          id: this.terminal,
          file: this.program.file,
          args: this.program.args,
          cmd: this.program.display.slice(0, 4096),
        },
        this.fence,
        false,
        {
          protocol: 1,
          agent: {
            runId: this.terminal,
            captureOutput: !this.program.shell,
            beforeSpawn,
          },
        },
      );
      this.stream = this.ptys.desktopStream(this.id);
      if (!this.stream || this.stream.generation !== this.terminal)
        throw new ConflictException('Terminal process changed.');
      this.observe(this.stream);
    } catch (error) {
      this.detail = (
        error instanceof Error ? error.message : 'Terminal launch failed.'
      ).slice(0, 512);
      // A failure after native allocation can leave a PTY behind. Clear the durable
      // execution grant only after its original owner confirms cleanup.
      if (!this.stopping) {
        try {
          if (this.ptys.desktopStream(this.id))
            await this.ptys.destroy(this.id, true);
          this.transition('failed_to_start');
        } catch {
          this.detail =
            'Terminal cleanup is unconfirmed. Stop this terminal before releasing the checkout.';
          this.transition('outcome_unknown');
        }
      }
      throw error;
    }
  }

  attachShared(stream: DesktopTerminalStream, interactive: boolean): void {
    clearTimeout(this.expiry);
    this.explicitInput = interactive;
    this.control = interactive ? 'agent' : 'command';
    this.stream = stream;
    stream.beginSharing();
    this.observe(stream);
  }
  private observe(stream: DesktopTerminalStream): void {
    const observe = () => {
      if (stream.termination && this.state === 'running' && !this.stopping) {
        this.subscription?.();
        this.transition(stream.termination.stopped ? 'stopped' : 'exited');
      } else this.wake();
    };
    this.subscription = stream.subscribe(observe);
    this.transition('running');
  }

  async changeControl(action: 'take-control' | 'hand-back') {
    if (this.state !== 'running' || this.stopping)
      throw new ConflictException('This terminal is no longer running.');
    if (action === 'hand-back') {
      await this.permission();
      if (this.control !== 'human' || this.ended || this.stopping)
        throw new ConflictException('Terminal control changed.');
      this.explicitInput = true;
    } else if (this.control === 'human') return;
    this.epoch++;
    this.control = action === 'take-control' ? 'human' : 'agent';
    if (this.stream) this.stream.controlRevision++;
    this.stream?.agentOutput?.share(this.control !== 'human');
    this.stream?.changed();
  }
  private assertObservable(epoch: number) {
    if (this.shared && this.ptys.desktopStream(this.id) !== this.stream)
      throw new ConflictException('This shared terminal generation ended.');
    if (this.shared && this.ptys.desktopStream(this.id) !== this.stream)
      throw new ConflictException('This shared terminal generation ended.');
    if (this.control === 'human' || this.epoch !== epoch)
      throw new ForbiddenException({
        code: 'human_in_control',
        message:
          'The person took control. Wait for them to hand back the terminal.',
      });
  }
  async write(
    requestId: string,
    data: string,
    signal: AbortSignal,
  ): Promise<number> {
    const epoch = this.epoch,
      bytes = Buffer.byteLength(data);
    this.assertObservable(epoch);
    if (this.queuedWrites >= 32 || this.queuedBytes + bytes > 128 * 1024)
      throw new ServiceUnavailableException(
        'Too much terminal input is pending.',
      );
    this.queuedWrites++;
    this.queuedBytes += bytes;
    const write = this.writeTail.then(() =>
      this.acceptWrite(requestId, data, epoch, signal),
    );
    this.writeTail = write.then(
      () => {},
      () => {},
    );
    try {
      return await write;
    } finally {
      this.queuedWrites--;
      this.queuedBytes -= bytes;
    }
  }
  private async acceptWrite(
    requestId: string,
    data: string,
    epoch: number,
    signal: AbortSignal,
  ): Promise<number> {
    signal.throwIfAborted();
    this.assertObservable(epoch);
    const permission = await this.permission();
    this.assertObservable(epoch);
    const hash = createHash('sha256').update(data).digest('hex');
    const old = this.writes.get(requestId);
    if (old) {
      if (old.hash !== hash)
        throw new ConflictException(
          'Input requestId already used for different input.',
        );
      if (!old.accepted) throw this.uncertainInput();
      return old.cursor;
    }
    const log = this.stream?.agentOutput;
    if (
      this.control !== 'agent' ||
      (!this.explicitInput && permission.mode !== 'launch')
    )
      throw new ForbiddenException(
        'Agent input requires interactive terminal permission.',
      );
    if (
      !log ||
      this.state !== 'running' ||
      this.stopping ||
      !this.ptys.isAlive(this.id)
    )
      throw new ConflictException('Terminal is no longer accepting input.');
    if (this.writes.size >= 4096)
      throw new ConflictException('Terminal input receipt limit reached.');
    signal.throwIfAborted();
    // Reserve before writing. A lost acknowledgement must never submit a second Enter.
    const cursor = log.sequence;
    const receipt = { hash, cursor, accepted: false };
    this.writes.set(requestId, receipt);
    try {
      this.ptys.write(this.id, data);
      receipt.accepted = true;
    } catch {
      throw this.uncertainInput();
    }
    return cursor;
  }
  private uncertainInput() {
    return new ConflictException({
      code: 'input_outcome_unknown',
      message:
        'Input acceptance is unknown. Inspect the terminal before deciding whether to submit again.',
    });
  }
  async read(options: TerminalReadOptions, signal: AbortSignal) {
    const epoch = this.epoch;
    this.assertObservable(epoch);
    const cursor = options.cursor ?? 0;
    const ready = () =>
      this.ended ||
      this.control === 'human' ||
      epoch !== this.epoch ||
      (options.waitFor !== 'exit' &&
        ((this.stream?.agentOutput?.sequence ?? 0) !== cursor ||
          options.view === 'screen'));
    if (options.waitMs && (!ready() || (options.settleMs && !this.ended))) {
      if (this.waiters.size >= 32)
        throw new ServiceUnavailableException('Too many terminal readers.');
      await new Promise<void>((resolve) => {
        let quiet: NodeJS.Timeout | undefined;
        const finish = () => {
          clearTimeout(timer);
          clearTimeout(quiet);
          this.waiters.delete(change);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const change = () => {
          if (!ready()) return;
          if (!options.settleMs || this.ended || epoch !== this.epoch)
            return finish();
          clearTimeout(quiet);
          quiet = setTimeout(finish, options.settleMs);
        };
        const timer = setTimeout(finish, options.waitMs);
        this.waiters.add(change);
        signal.addEventListener('abort', finish, { once: true });
        if (signal.aborted) finish();
        else change();
      });
    }
    signal.throwIfAborted();
    this.assertObservable(epoch);
    if (options.view === 'screen' && this.stream) {
      const cursor = this.stream.agentOutput?.sequence ?? 0;
      const screen = await this.ptys.screens.viewport(this.id);
      signal.throwIfAborted();
      this.assertObservable(epoch);
      return {
        ...this.summary(),
        output: screen.data.slice(0, options.maxChars),
        nextCursor: cursor,
        screen: {
          rows: screen.rows,
          cols: screen.cols,
          cursor: screen.cursor,
          alternate: screen.alternate,
        },
        truncated: screen.data.length > options.maxChars,
      };
    }
    const log = this.stream?.agentOutput;
    const includeTail =
      log &&
      this.state === 'exited' &&
      this.stream?.termination?.code &&
      options.view !== 'tail' &&
      log.sequence - cursor > options.maxChars;
    const budget = includeTail
      ? Math.max(2, Math.floor(options.maxChars / 2))
      : options.maxChars;
    const page = await log?.read(cursor, budget, options.view === 'tail');
    signal.throwIfAborted();
    this.assertObservable(epoch);
    return {
      ...this.summary(),
      ...(page ?? { output: '', nextCursor: 0, more: false, gap: false }),
      ...(includeTail && page?.more
        ? { failureTail: log.page(0, options.maxChars - budget, true) }
        : {}),
    };
  }
  async stop(): Promise<void> {
    if (this.ended && this.state !== 'outcome_unknown') return;
    if (this.stopWork) return this.stopWork;
    this.stopping = true;
    clearTimeout(this.expiry);
    this.stopWork = (async () => {
      await this.startWork?.catch(() => {});
      await this.ptys.destroy(this.id, true);
      this.subscription?.();
      this.transition('stopped');
    })();
    try {
      await this.stopWork;
    } finally {
      this.stopWork = undefined;
      this.stopping = false;
    }
  }
  dispose(): void {
    clearTimeout(this.expiry);
    this.subscription?.();
    this.epoch++;
    this.wake();
    this.writes.clear();
    if (this.shared) this.stream?.endSharing();
  }
}
