import {
  Injectable,
  Inject,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { and, asc, eq, gt, inArray, isNotNull, or } from 'drizzle-orm';
import type {
  LeadMessagePage,
  LeadMessagesInput,
  LeadSendMessageInput,
} from '@elevenex/shared';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import { CodexHistoryService } from '../codex-runtime/codex-history.service.js';
import {
  sessions as sessionRows,
  leadParallelRequests as routes,
} from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { OrchestratorBoard } from './board.service.js';
import { MessageStoreService } from './message-store.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { ParallelRouting } from './parallel-routing.js';
import { ParallelExecution } from './parallel-execution.js';
import {
  slotStates,
  withinBudget,
  type ParallelRequest,
} from './parallel-identity.js';

const pending = ['waiting', ...slotStates] as const;

/** Owns request-specific sessions independently from the primary Lead. */
@Injectable()
export class LeadParallelService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger(LeadParallelService.name);
  private readonly routing: ParallelRouting;
  private readonly execution: ParallelExecution;
  private readonly watched = new Set<number>();
  private readonly scheduled = new Map<
    number,
    ReturnType<typeof setImmediate>
  >();
  private readonly running = new Map<
    number,
    { leadId: number; controller: AbortController }
  >();
  private readonly blocked = new Set<number>();
  private readonly retiring = new Set<number>();
  private stopped = false;
  private get db() {
    return this.board.db;
  }
  constructor(
    private readonly board: OrchestratorBoard,
    messages: MessageStoreService,
    private readonly sessions: SessionsService,
    registry: AgentRuntimeRegistryService,
    private readonly navigation: NavigationEventsService,
    decisions: OrchestratorDecisions,
    @Inject(CodexHistoryService)
    private readonly history?: Pick<CodexHistoryService, 'getHistory'>,
  ) {
    this.routing = new ParallelRouting(board, messages);
    this.execution = new ParallelExecution(
      board,
      messages,
      sessions,
      registry,
      navigation,
      decisions,
    );
  }

  send(input: LeadSendMessageInput, automatic = true) {
    const row = this.routing.send(input, automatic);
    if (row.response && row.delivery === 'queued') {
      this.watched.add(input.leadId);
      this.schedule(input.leadId);
    }
    return row;
  }

  project(leadId: number, input: LeadMessagesInput, page: LeadMessagePage) {
    return this.routing.project(leadId, input, page);
  }

  /** Only the explicit status action can check a retired request. Keep
   * ordinary page loads free of provider work, including on reconnect. */
  recheck(leadId: number, messageId: number): boolean {
    const row = this.db
      .select()
      .from(routes)
      .where(and(eq(routes.leadId, leadId), eq(routes.messageId, messageId)))
      .get();
    if (!row) return false;
    if (
      this.stopped ||
      this.running.has(messageId) ||
      !this.history ||
      row.state !== 'unconfirmed' ||
      !row.nativeThreadId ||
      !row.promptId ||
      row.sessionId !== null
    )
      return true;
    const lead = this.board.row(leadId);
    if (
      lead.state === 'closed' ||
      lead.turnInterrupted ||
      lead.sessionId !== row.hostSessionId
    )
      return true;
    const controller = new AbortController();
    this.running.set(messageId, { leadId, controller });
    void this.execution
      .recheck(row, this.history, controller.signal)
      .catch(() => this.log.warn('Could not verify a saved Lead reply.'))
      .finally(() => this.running.delete(messageId));
    return true;
  }

  private readonly changed = (leadId?: number) => {
    // A worker finishing can release machine capacity for a different Lead.
    for (const id of this.watched)
      if (!leadId || id === leadId || this.blocked.has(id)) this.schedule(id);
  };

  async onApplicationBootstrap() {
    this.navigation.on('orchestrator-changed', this.changed);
    let after = 0;
    while (!this.stopped) {
      const page = this.db
        .select({ id: routes.messageId, leadId: routes.leadId })
        .from(routes)
        .where(
          and(
            gt(routes.messageId, after),
            or(inArray(routes.state, pending), isNotNull(routes.sessionId)),
          ),
        )
        .orderBy(asc(routes.messageId))
        .limit(32)
        .all();
      if (!page.length) break;
      for (const row of page) {
        after = row.id;
        this.watched.add(row.leadId);
        this.schedule(row.leadId);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  onModuleDestroy() {
    this.stopped = true;
    this.navigation.off('orchestrator-changed', this.changed);
    for (const timer of this.scheduled.values()) clearImmediate(timer);
    this.scheduled.clear();
    for (const job of this.running.values()) job.controller.abort();
    this.blocked.clear();
    this.watched.clear();
  }

  schedule(leadId: number) {
    if (this.stopped || !this.watched.has(leadId) || this.scheduled.has(leadId))
      return;
    this.scheduled.set(
      leadId,
      setImmediate(() => {
        this.scheduled.delete(leadId);
        try {
          this.pump(leadId);
        } catch {
          this.log.warn('Could not reconcile a Lead request.');
        }
      }),
    );
  }

  cancel(leadId: number, kind: 'close' | 'stop') {
    for (const job of this.running.values())
      if (job.leadId === leadId) job.controller.abort();
    const rows = this.db
      .select()
      .from(routes)
      .where(
        and(
          eq(routes.leadId, leadId),
          inArray(routes.state, kind === 'close' ? pending : slotStates),
        ),
      )
      .limit(100)
      .all();
    const reason =
      kind === 'close'
        ? 'The Lead was closed.'
        : 'Work on this message was stopped.';
    for (const row of rows) this.execution.fail(row, 'failed', reason);
    // These messages have not reached any provider. Keep them on the Lead.
    if (kind === 'stop')
      this.db
        .delete(routes)
        .where(and(eq(routes.leadId, leadId), eq(routes.state, 'waiting')))
        .run();
    this.schedule(leadId);
  }

  /** Only the short claim step is serialized per Lead. Provider work is
   * tracked by public message, including during cancellation and cleanup. */
  private pump(leadId: number) {
    this.blocked.delete(leadId);
    const old = this.db
      .select()
      .from(routes)
      .where(
        and(
          eq(routes.leadId, leadId),
          isNotNull(routes.sessionId),
          inArray(routes.state, ['failed', 'completed', 'unconfirmed']),
        ),
      )
      .limit(100)
      .all();
    for (const row of old) {
      if (this.running.has(row.messageId) || this.retiring.has(row.messageId))
        continue;
      this.retiring.add(row.messageId);
      void this.retire(row)
        .then((retired) => {
          if (retired) this.schedule(leadId);
        })
        .catch(() => this.log.warn('Could not retire a Lead request.'))
        .finally(() => this.retiring.delete(row.messageId));
    }
    const rows = this.db
      .select()
      .from(routes)
      .where(and(eq(routes.leadId, leadId), inArray(routes.state, pending)))
      .orderBy(asc(routes.messageId))
      .limit(100)
      .all();
    if (!rows.length) {
      this.watched.delete(leadId);
      return;
    }
    this.watched.add(leadId);
    const lead = this.board.row(leadId);
    if (
      lead.state === 'closed' ||
      lead.turnInterrupted ||
      rows.some((row) => row.hostSessionId !== lead.sessionId)
    ) {
      this.cancel(leadId, lead.state === 'closed' ? 'close' : 'stop');
      this.sessions.emit('lead-parallel-settled', { leadId });
      return;
    }
    if (lead.state !== 'active' || !withinBudget(lead)) return;

    for (const row of rows) {
      if (row.state === 'waiting' || this.running.has(row.messageId)) continue;
      // Process saved outcomes before starting new work. No timer polls
      // dormant assignments. Their matching worker events wake this pump.
      this.start(row, true);
    }
    if (!rows.some((row) => row.state === 'waiting')) return;
    // A provider that failed to shut down still owns its resources. Do not
    // accumulate more sessions while it is being retired.
    if (old.length) return;
    const claims = this.routing.claim(lead);
    if (claims.blocked) this.blocked.add(leadId);
    for (const row of claims.rows) this.start(row, false);
    if (claims.rows.length || claims.updated)
      this.navigation.orchestratorPreparationChanged(leadId);
  }

  private start(row: ParallelRequest, recovery: boolean) {
    const { leadId, messageId } = row;
    const controller = new AbortController();
    this.running.set(messageId, { leadId, controller });
    void this.process(row, recovery, controller.signal)
      .catch(() => {
        this.log.warn('Could not settle a Lead request.');
      })
      .finally(() => this.running.delete(messageId));
  }

  private async process(
    row: ParallelRequest,
    recovery: boolean,
    signal: AbortSignal,
  ) {
    const { leadId, messageId } = row;
    try {
      const result = await this.execution.process(row, recovery, signal);
      if (result === 'blocked' && !this.stopped) this.blocked.add(leadId);
    } catch {
      if (!signal.aborted)
        this.execution.fail(
          row,
          'failed',
          'Work on this message could not start.',
        );
    }
    if (this.stopped) return;
    const current = this.db
      .select({ state: routes.state, phase: routes.phase })
      .from(routes)
      .where(eq(routes.messageId, messageId))
      .get();
    if (!current || !slotStates.some((s) => s === current.state)) {
      this.schedule(leadId);
      this.sessions.emit('lead-parallel-settled', { leadId });
      this.sessions.emit('session-handoff-changed', {
        sessionId: row.hostSessionId,
      });
    } else if (row.phase !== 'worker' && current.phase === 'worker')
      this.schedule(leadId);
  }

  private async retire(row: ParallelRequest) {
    if (!row.sessionId) return true;
    const session = this.db
      .select({ id: sessionRows.id, temporary: sessionRows.isTemporary })
      .from(sessionRows)
      .where(eq(sessionRows.id, row.sessionId))
      .get();
    if (!session) return true;
    if (!session.temporary || session.id === row.hostSessionId) return false;
    try {
      await this.sessions.delete(row.sessionId);
      return true;
    } catch {
      this.log.warn(
        'Could not retire a parallel session. Keeping its slot reserved.',
      );
      return false;
    }
  }
}
