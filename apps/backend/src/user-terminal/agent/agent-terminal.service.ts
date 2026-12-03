import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { and, eq, isNotNull } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import type { TaskTerminalAgent } from '@elevenex/shared';
import { DRIZZLE, type DrizzleDB } from '../../database/database.provider.js';
import {
  sessions,
  workspaces,
  userTerminals,
} from '../../database/schema/index.js';
import { NavigationEventsService } from '../../navigation/navigation-events.service.js';
import { assertWorkspaceCanExecute } from '../../workspaces/workspace-ownership.js';
import { reportedTerminalTitle } from '../terminal-title.js';
import { UserPtyManager } from '../user-pty-manager.service.js';
import {
  AgentTerminalRun,
  type TerminalPermission,
  type TerminalReadOptions,
} from './agent-terminal-run.js';
import { TerminalJournal, type TerminalActor } from './terminal-journal.js';
import {
  terminalDirectory,
  terminalProgram,
  type AgentLaunch,
} from './terminal-launch-spec.js';

const assignment = (task: typeof workspaces.$inferSelect) =>
  JSON.stringify([
    task.path,
    task.poolWorktreeId,
    task.taskConfig,
    task.unlinkedAt,
  ]);
const unavailable = () =>
  new NotFoundException(
    'No shared terminal with that handle in this conversation and task.',
  );

@Injectable()
export class AgentTerminalService implements OnModuleDestroy {
  private readonly runs = new Map<string, AgentTerminalRun>();
  private readonly shares = new Map<number, AgentTerminalRun>();
  private closing = false;
  private readonly disposals = new Map<string, Promise<void>>();

  shared(id: number) {
    return this.shares.get(id)?.metadata();
  }

  async share(
    taskId: number,
    id: number,
    sessionId: number,
    generation: string,
    interactive: boolean,
  ) {
    const task = await this.checkout(taskId);
    const expected = assignment(task);
    const stream = this.ptys.desktopStream(id);
    const policy = async (): Promise<TerminalPermission> => {
      const session = this.db
        .select({
          workspaceId: sessions.workspaceId,
          surface: sessions.surface,
          status: sessions.status,
          planMode: sessions.planMode,
          activeAgentProvider: sessions.activeAgentProvider,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get();
      const current = await this.checkout(taskId);
      if (
        !session ||
        session.workspaceId !== taskId ||
        session.surface === 'agent' ||
        session.status === 'archived' ||
        assignment(current) !== expected ||
        !stream ||
        stream.generation !== generation ||
        this.ptys.desktopStream(id) !== stream
      )
        throw new ConflictException(
          'This conversation or terminal is no longer available.',
        );
      return {
        mode: session.planMode ? 'plan' : 'request',
        identity: session.activeAgentProvider,
      };
    };
    const permission = await policy();
    if (interactive && permission.mode === 'plan')
      throw new ForbiddenException('Plan mode permits observation only.');
    if (!stream || !this.ptys.isAlive(id))
      throw new ConflictException('Open a live terminal to share it.');
    if (this.runs.size >= 128 && !this.shares.has(id))
      throw new ConflictException('Terminal capacity reached.');
    this.unshare(id);
    const run = new AgentTerminalRun(
      { runId: randomUUID(), sessionId, taskId, state: 'running' },
      id,
      'Shared terminal',
      task.path,
      { file: '', args: [], display: '', shell: true },
      this.ptys,
      this.journal,
      permission,
      policy,
      true,
    );
    this.runs.set(run.terminal, run);
    this.shares.set(id, run);
    this.ptys.detachLegacyViewer(id);
    run.attachShared(stream, interactive);
  }

  unshare(id: number) {
    const previous = this.shares.get(id);
    if (!previous) return;
    this.shares.delete(id);
    this.runs.delete(previous.terminal);
    previous.dispose();
  }
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly journal: TerminalJournal,
    private readonly ptys: UserPtyManager,
    private readonly navigation: NavigationEventsService,
  ) {}

  observed(id: string): void {
    const run = this.runs.get(id);
    if (run) run.viewed = true;
  }
  metadata(id: string): TaskTerminalAgent | undefined {
    return this.runs.get(id)?.metadata();
  }
  private assertAssignment(taskId: number, expected: string): void {
    const confirmed = this.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, taskId))
      .get();
    if (
      !confirmed ||
      confirmed.taskState !== 'ready' ||
      confirmed.linkStatus !== 'linked' ||
      confirmed.archivedAt ||
      confirmed.taskFinishRequest ||
      assignment(confirmed) !== expected
    )
      throw new ConflictException('Terminal checkout changed.');
  }
  private async checkout(id: number) {
    const task = await assertWorkspaceCanExecute(this.db, id);
    if (!task || task.isDefault || task.taskFinishRequest || this.closing)
      throw new ConflictException('This task is not accepting terminal work.');
    return task;
  }
  async launch(
    actor: TerminalActor,
    spec: AgentLaunch,
    policy: () => Promise<TerminalPermission>,
    reveal: boolean,
    read: TerminalReadOptions,
    signal: AbortSignal,
  ) {
    const [task, permission] = await Promise.all([
      this.checkout(actor.taskId),
      policy(),
    ]);
    if (permission.mode === 'plan')
      throw new ForbiddenException('Leave plan mode to request a terminal.');
    const program = terminalProgram(spec);
    const cwd = await terminalDirectory(task.path, spec.cwd);
    const expected = assignment(task);
    const title =
      spec.title ??
      (spec.mode === 'shell'
        ? 'Agent shell'
        : (reportedTerminalTitle(spec.argv?.[0] ?? '') ?? 'Agent command'));
    const hash = createHash('sha256')
      .update(JSON.stringify([expected, cwd, title, program]))
      .digest('hex');
    const old = this.journal.byRequest(actor, spec.requestId);
    if (old) {
      if (old.fingerprint !== hash)
        throw new ConflictException(
          'This requestId belongs to a different launch.',
        );
      return this.read(actor, old.runId, read, signal);
    }
    const check = async () => {
      const current = await policy();
      const latest = await this.checkout(actor.taskId);
      if (
        assignment(latest) !== expected ||
        (await terminalDirectory(latest.path, spec.cwd)) !== cwd
      )
        throw new ConflictException(
          'This terminal belongs to an earlier checkout assignment.',
        );
      this.assertAssignment(latest.id, expected);
      return current;
    };
    signal.throwIfAborted();
    const currentTaskFull =
      this.db
        .select({ id: userTerminals.id })
        .from(userTerminals)
        .where(
          and(
            eq(userTerminals.workspaceId, task.id),
            isNotNull(userTerminals.desktopOwner),
          ),
        )
        .limit(16)
        .all().length === 16;
    if (this.runs.size >= 128 || currentTaskFull) {
      const expired = [...this.runs.values()].find(
        (run) =>
          !run.shared &&
          !run.viewed &&
          run.state !== 'outcome_unknown' &&
          run.ended &&
          (!currentTaskFull || run.taskId === task.id),
      );
      if (expired) await this.remove(expired);
      if (this.runs.size >= 128)
        throw new ConflictException(
          'Terminal capacity reached. Dispose an ended terminal.',
        );
    }
    signal.throwIfAborted();
    this.assertAssignment(task.id, expected);
    const admission = this.journal.reserve(
      actor,
      spec.requestId,
      hash,
      task.path,
      program.file,
      title,
    );
    const id = admission.receipt.runId;
    if (admission.tabId === undefined)
      return this.read(actor, id, read, signal);
    const run = new AgentTerminalRun(
      admission.receipt,
      admission.tabId,
      title,
      cwd,
      program,
      this.ptys,
      this.journal,
      permission,
      check,
    );
    this.runs.set(id, run);
    if (reveal || permission.mode === 'request')
      this.navigation.openTerminal(id, actor.taskId, actor.sessionId);
    if (permission.mode === 'launch')
      await run.start(false, true).catch((error) => {
        if (run.state !== 'failed_to_start') throw error;
      });
    return run.read(
      permission.mode === 'request' ? { ...read, waitMs: 0 } : read,
      signal,
    );
  }
  reveal(actor: TerminalActor, id: string): void {
    this.live(actor, id);
    this.navigation.openTerminal(id, actor.taskId, actor.sessionId);
  }
  private live(actor: TerminalActor, id: string) {
    const run = this.runs.get(id);
    if (
      !run ||
      run.taskId !== actor.taskId ||
      run.sessionId !== actor.sessionId
    )
      throw unavailable();
    return run;
  }
  async read(
    actor: TerminalActor,
    id: string,
    options: TerminalReadOptions,
    signal: AbortSignal,
  ) {
    if (this.runs.has(id)) return this.live(actor, id).read(options, signal);
    const receipt = this.journal.byId(actor, id);
    if (!receipt) throw unavailable();
    return {
      terminal: id,
      state: receipt.state,
      exitCode: receipt.exitCode,
      outputExpired: true,
    };
  }
  list(
    actor: TerminalActor,
    requestId?: string,
    before?: { at: number; id: string },
  ) {
    const receipts = requestId
      ? [this.journal.byRequest(actor, requestId)].filter((row) => !!row)
      : this.journal.recent(actor, before);
    const shares =
      requestId || before
        ? []
        : [...this.shares.values()]
            .filter(
              (run) =>
                run.sessionId === actor.sessionId &&
                run.taskId === actor.taskId,
            )
            .map((run) => ({ ...run.summary(), shared: true }));
    const last = receipts.length === 33 ? receipts[31] : undefined;
    return {
      ...(last ? { nextCursor: { at: last.createdAt, id: last.runId } } : {}),
      terminals: [
        ...shares,
        ...receipts.slice(0, 32).map((row) => ({
          requestId: row.requestId,
          ...(this.runs.get(row.runId)?.summary() ?? {
            terminal: row.runId,
            state: row.state,
            exitCode: row.exitCode,
            outputExpired: true,
          }),
        })),
      ],
    };
  }
  async write(
    actor: TerminalActor,
    id: string,
    requestId: string,
    data: string,
    read: TerminalReadOptions,
    signal: AbortSignal,
  ) {
    const run = this.live(actor, id);
    const cursor = await run.write(requestId, data, signal);
    return run.read({ ...read, cursor, settleMs: 40 }, signal);
  }
  async stop(actor: TerminalActor, id: string, dispose: boolean) {
    const run = this.runs.get(id);
    if (!run) {
      const receipt = this.journal.byId(actor, id);
      if (!receipt) throw unavailable();
      return { terminal: id, state: receipt.state, outputExpired: true };
    }
    this.live(actor, id);
    if (run.shared)
      throw new ForbiddenException(
        'This terminal belongs to the person. They can stop it in Terminal.',
      );
    if (run.control === 'human')
      throw new ForbiddenException('The person controls this terminal.');
    if (dispose && !run.ended)
      throw new ConflictException(
        'Stop the terminal before disposing its output.',
      );
    await run.stop();
    if (dispose) await this.remove(run);
    return run.summary();
  }
  async desktopAction(
    id: string,
    action:
      | 'approve-command'
      | 'approve-interactive'
      | 'take-control'
      | 'hand-back',
  ) {
    const run = this.runs.get(id);
    if (!run) throw unavailable();
    if (action === 'approve-command' || action === 'approve-interactive') {
      if (action === 'approve-command' && run.program.shell)
        throw new ConflictException(
          'A persistent shell requires interactive consent.',
        );
      await run.start(true, action === 'approve-interactive');
    } else await run.changeControl(action);
  }
  async closeTab(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (run) {
      await run.stop();
      await this.remove(run);
    }
  }
  private remove(run: AgentTerminalRun): Promise<void> {
    const existing = this.disposals.get(run.terminal);
    if (existing) return existing;
    const cleanup = this.dispose(run).finally(() =>
      this.disposals.delete(run.terminal),
    );
    this.disposals.set(run.terminal, cleanup);
    return cleanup;
  }
  private async dispose(run: AgentTerminalRun) {
    if (!run.ended) throw new ConflictException('Terminal is still running.');
    await this.ptys.destroy(run.id, true);
    this.ptys.forgetDesktop(run.id);
    this.journal.removeTab(run.id, run.terminal);
    run.dispose();
    this.runs.delete(run.terminal);
  }
  starting(id: number): boolean {
    return [...this.runs.values()].some(
      (run) => run.id === id && run.state === 'starting',
    );
  }
  unconfirmed(taskId: number) {
    return this.journal.unconfirmed(taskId);
  }
  async closeTask(taskId: number) {
    for (const run of [...this.runs.values()]) {
      if (run.taskId !== taskId) continue;
      if (run.shared) this.unshare(run.id);
      else await this.closeTab(run.terminal);
    }
    if (await this.unconfirmed(taskId))
      throw new ConflictException(
        'An earlier engine lost contact with a running terminal. The checkout remains reserved. Restart the task machine to confirm cleanup.',
      );
  }
  async onModuleDestroy() {
    this.closing = true;
    for (const id of [...this.shares.keys()]) this.unshare(id);
    await Promise.allSettled(
      [...this.runs.values()].map((run) => this.closeTab(run.terminal)),
    );
    this.runs.clear();
  }
}
