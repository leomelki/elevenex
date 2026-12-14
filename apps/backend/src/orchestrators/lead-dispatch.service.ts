import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import type {
  LeadMarkReadInput,
  LeadMessage,
  LeadMessagesInput,
  LeadSendMessageInput,
} from '@elevenex/shared';
import { and, asc, gt, ne } from 'drizzle-orm';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import type { AgentRuntimeProvider } from '../agent-runtime/agent-runtime.types.js';
import { latestConversationReply } from '../agent-runtime/conversation-export.service.js';
import { orchestrators as leads } from '../database/schema/index.js';
import { untilSessionDeadline } from '../mcp/tools/session-deadline.js';
import {
  hasQueuedWork,
  isSessionSettled,
  pendingActionKey,
} from '../mcp/tools/session-runtime-state.util.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { OrchestratorBoard } from './board.service.js';
import {
  pendingHostWork,
  quarantineWake,
  recoverPrompt,
  type HostWork,
} from './lead-turn-recovery.js';
import { currentHost, hostAvailable } from './host-availability.js';
import { buildLeadPrompt } from './lead-context.js';
import { LeadPublications } from './lead-publications.service.js';
import { MessageStoreService } from './message-store.service.js';
import { SideDelivery } from './side-delivery.service.js';

const unknownDelivery =
  'Delivery is unconfirmed. Check the original conversation before starting a new one to continue queued messages.';
type Lead = typeof leads.$inferSelect;

/** Human posts enter SQLite immediately. Only the current host can claim a
 * prompt, and the same transaction fence keeps the wake outbox behind it. */
@Injectable()
export class LeadDispatchService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger(LeadDispatchService.name);
  private readonly lifetime = new AbortController();
  private readonly running = new Set<number>();
  private readonly dirty = new Set<number>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly retries = new Map<number, number>();
  private get db() {
    return this.board.db;
  }
  private get stopped() {
    return this.lifetime.signal.aborted;
  }

  constructor(
    private readonly board: OrchestratorBoard,
    private readonly messages: MessageStoreService,
    readonly publications: LeadPublications,
    private readonly side: SideDelivery,
    private readonly registry: AgentRuntimeRegistryService,
    private readonly sessions: SessionsService,
    private readonly navigation: NavigationEventsService,
  ) {}

  page(input: LeadMessagesInput) {
    const lead = this.board.row(input.leadId);
    this.messages.seed(lead.id, lead.goal);
    return {
      ...this.messages.page(input),
      sideAvailable: lead.state === 'active' && this.side.available(lead.id),
    };
  }
  markRead(input: LeadMarkReadInput) {
    this.messages.markRead(input);
    this.navigation.orchestratorPreparationChanged(input.leadId);
  }
  send(input: LeadSendMessageInput) {
    const lead = this.board.row(input.leadId);
    if (lead.state !== 'active' && lead.state !== 'paused')
      throw new ConflictException('This lead is closed.');
    const side =
      input.side ??
      (input.rootId && this.messages.get(lead.id, input.rootId)?.side);
    if (side && (lead.state !== 'active' || !this.side.available(lead.id)))
      throw new ConflictException(
        'Side questions are unavailable for this lead.',
      );
    this.messages.seed(lead.id, lead.goal);
    const message = this.messages.send(input);
    this.navigation.orchestratorPreparationChanged(lead.id);
    if (message.delivery === 'queued') {
      if (message.side) this.side.start(lead.id);
      else this.schedule(lead.id);
    }
    return message;
  }

  async onApplicationBootstrap() {
    // Nest must not accept new dispatches while a later recovery page is
    // still classifying pre-restart claims as interrupted.
    await this.recover();
  }
  onModuleDestroy() {
    this.lifetime.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.dirty.clear();
    this.retries.clear();
  }

  private async recover() {
    let after = 0;
    while (!this.stopped) {
      const page = this.db
        .select({ id: leads.id })
        .from(leads)
        .where(and(gt(leads.id, after), ne(leads.state, 'closed')))
        .orderBy(asc(leads.id))
        .limit(32)
        .all();
      if (!page.length) return;
      for (const { id } of page) {
        after = id;
        this.side.recover(id);
        if (this.running.has(id)) continue;
        for (const message of this.messages.pending(id)) {
          this.messages.transition(
            id,
            message.id,
            ['dispatching'],
            'unconfirmed',
            { error: unknownDelivery },
          );
        }
        this.schedule(id);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  resume(leadId: number) {
    this.side.start(leadId);
    this.schedule(leadId);
  }
  close(leadId: number) {
    this.side.cancel(leadId);
    for (const side of [false, true]) {
      for (const message of this.messages.pending(leadId, side)) {
        this.messages.transition(
          leadId,
          message.id,
          ['queued', 'dispatching', 'accepted', 'unconfirmed'],
          'failed',
          { error: 'The lead was closed before a reply arrived.' },
        );
      }
    }
    clearTimeout(this.timers.get(leadId));
    this.timers.delete(leadId);
    this.retries.delete(leadId);
  }

  interrupted(leadId: number, sessionId: number) {
    const turn = this.publications.latest(sessionId);
    if (turn)
      this.publications.finish(turn, undefined, 'The lead was stopped.');
    this.cancelOutstanding(leadId, sessionId, 'The lead was stopped.');
  }

  private cancelOutstanding(leadId: number, sessionId: number, error: string) {
    for (const message of this.messages.pending(leadId)) {
      if (message.hostSessionId === sessionId)
        this.messages.transition(
          leadId,
          message.id,
          ['dispatching', 'accepted', 'unconfirmed'],
          'failed',
          { error },
        );
    }
    this.navigation.orchestratorPreparationChanged(leadId);
  }

  schedule(leadId: number, delay = 0) {
    if (this.stopped) return;
    if (this.running.has(leadId) && !delay) {
      this.dirty.add(leadId);
      return;
    }
    if (this.timers.has(leadId)) {
      if (delay) return;
      clearTimeout(this.timers.get(leadId));
    }
    const timer = setTimeout(() => {
      this.timers.delete(leadId);
      if (this.running.has(leadId)) {
        this.dirty.add(leadId);
        return;
      }
      this.running.add(leadId);
      void this.pump(leadId)
        .catch((error) => {
          this.log.warn(error);
          this.retry(leadId);
        })
        .finally(() => {
          this.running.delete(leadId);
          if (this.dirty.delete(leadId)) this.schedule(leadId);
        });
    }, delay);
    timer.unref();
    this.timers.set(leadId, timer);
  }

  private retry(leadId: number) {
    const attempt = this.retries.get(leadId) ?? 0;
    if (attempt >= 3) return false;
    this.retries.set(leadId, attempt + 1);
    this.schedule(leadId, 500 * 2 ** attempt);
    return true;
  }

  private async pump(leadId: number) {
    const lead = this.board.row(leadId);
    const sessionId = lead.sessionId;
    if (!sessionId || lead.state === 'closed') return;
    const work = pendingHostWork(this.db, leadId, sessionId);
    if (!work && !this.messages.next(leadId)) return;
    const provider = this.registry.getProvider(lead.leadAgent.provider);
    const state = await untilSessionDeadline(
      provider.getRuntimeState(sessionId, { initialize: false }),
      5000,
      this.lifetime.signal,
    );
    if (this.stopped) return;
    if (!state) {
      this.retry(leadId);
      return;
    }
    const failed = state.runPhase === 'error';
    if (
      (!failed && !isSessionSettled(state)) ||
      state.planMode ||
      state.queuePaused ||
      pendingActionKey(state) ||
      hasQueuedWork(state)
    )
      return;
    const current = this.board.row(leadId);
    if (current.sessionId !== sessionId || current.state === 'closed') return;
    if (work && !(await this.settle(work, provider, failed))) return;
    this.retries.delete(leadId);
    // Older engines could steer multiple wake batches into one native turn.
    // Reconcile each remaining claim separately before admitting new work.
    if (work?.wake?.state === 'accepted') {
      const remaining = pendingHostWork(this.db, leadId, sessionId)?.wake;
      if (remaining?.state === 'accepted' && remaining.id !== work.wake.id) {
        this.schedule(leadId);
        return;
      }
    }
    const host = this.board.row(leadId);
    if (host.state !== 'active' || host.sessionId !== sessionId) return;
    const next = this.messages.next(leadId);
    if (!next) {
      if (
        !failed &&
        this.sessions.delegationHandoffs.outbox.ready(sessionId).length
      )
        this.sessions.emit('session-handoff-changed', { sessionId });
      return;
    }
    if (!hostAvailable(this.db, leadId, sessionId, false)) return;
    await this.sessions.assertSessionWorkspaceLinked(sessionId);
    if (this.stopped) return;
    await this.submit(host, sessionId, provider, next);
  }

  private async settle(
    work: HostWork,
    provider: AgentRuntimeProvider,
    failed: boolean,
  ): Promise<boolean> {
    const { leadId, sessionId, turn, unfinished, active, wake, launch } = work;
    if (
      turn &&
      unfinished &&
      !failed &&
      !launch &&
      (unfinished.postId ||
        (unfinished.wakeId &&
          !unfinished.milestone &&
          Object.keys(turn.cards).every((key) => key === 'leadUpdate')))
    ) {
      // The public result is already determined. Avoid loading the execution
      // history just to discard it on every routine update.
      return this.publications.finish(turn, undefined);
    }
    const history = await untilSessionDeadline(
      provider.getHistory(sessionId, { changeDetails: 'summary' }),
      5000,
      this.lifetime.signal,
    ).catch(() => undefined);
    if (this.stopped || this.board.row(leadId).sessionId !== sessionId)
      return false;
    if (!history && this.retry(leadId)) return false;
    const index = history?.findLastIndex((item) => item.kind === 'user') ?? -1;
    const prompt = history?.[index];
    if (prompt && recoverPrompt(this.db, work, prompt))
      this.navigation.orchestratorChanged(leadId);
    const bound = this.publications.latest(sessionId);
    if (bound?.delivery && !bound.delivery.completed) {
      if (unfinished && bound.id !== turn?.id) return false;
      const matches = prompt?.id === bound.promptId;
      const answer =
        matches && history
          ? latestConversationReply(history.slice(index))?.content
          : undefined;
      if (!failed && !answer && !bound.delivery.postId && this.retry(leadId))
        return false;
      if (matches)
        return this.publications.finish(
          bound,
          answer,
          failed ? 'The lead turn failed.' : undefined,
        );
      if (bound.delivery.wakeId)
        return this.publications.finish(
          bound,
          undefined,
          'The wake could not be reconciled.',
        );
    }
    if (active && active.delivery !== 'unconfirmed') {
      if (!failed && this.retry(leadId)) return false;
      this.messages.transition(
        leadId,
        active.id,
        ['dispatching', 'accepted'],
        'unconfirmed',
        { error: unknownDelivery },
      );
      this.navigation.orchestratorPreparationChanged(leadId);
    } else if (wake?.state === 'accepted') {
      if (this.retry(leadId)) return false;
      quarantineWake(this.db, work);
      this.navigation.orchestratorPreparationChanged(leadId);
    }
    return true;
  }

  private async submit(
    lead: Lead,
    sessionId: number,
    provider: AgentRuntimeProvider,
    message: LeadMessage,
  ) {
    const leadId = lead.id;
    const token = randomUUID();
    const thread = message.rootId
      ? this.messages.page({
          leadId,
          rootId: message.rootId,
          view: 'main',
          before: message.id,
          limit: 8,
        })
      : undefined;
    const body = buildLeadPrompt({
      message,
      root: thread?.root,
      replies: thread?.messages,
      threads: this.messages.page({ leadId, view: 'threads', limit: 6 })
        .messages,
    });
    const claimed = this.db.transaction(
      (tx) =>
        this.board.forSession(sessionId).id === leadId &&
        hostAvailable(tx, leadId, sessionId, false) &&
        this.messages.transition(
          leadId,
          message.id,
          ['queued'],
          'dispatching',
          { hostSessionId: sessionId, promptId: 'claim:' + token },
        ),
      { behavior: 'immediate' },
    );
    if (!claimed) return;
    this.navigation.orchestratorPreparationChanged(leadId);
    let dispatched = false;
    const accepted = () => {
      if (this.stopped || this.board.row(leadId).sessionId !== sessionId)
        return;
      if (
        this.messages.transition(
          leadId,
          message.id,
          ['dispatching', 'unconfirmed'],
          'accepted',
        )
      ) {
        this.navigation.orchestratorPreparationChanged(leadId);
        this.schedule(leadId);
      }
    };
    const failed = () => {
      if (this.stopped) return;
      if (
        this.messages.transition(
          leadId,
          message.id,
          ['dispatching'],
          dispatched ? 'unconfirmed' : 'failed',
          {
            error: dispatched
              ? unknownDelivery
              : 'The lead could not start this message.',
          },
        )
      ) {
        this.navigation.orchestratorPreparationChanged(leadId);
        // A provider can save the prompt even if its acknowledgement was
        // lost. Look for its receipt, without ever requeuing this send.
        this.schedule(leadId);
      }
    };
    try {
      const result = await untilSessionDeadline(
        provider
          .submitPrompt(
            sessionId,
            '[Elevenex lead message ' + token + ']\n\n' + body,
            undefined,
            undefined,
            {
              waitForCompletion: false,
              human: true,
              queue: false,
              beforeDispatch: (disposition) => {
                this.lifetime.signal.throwIfAborted();
                if (
                  !currentHost(this.db, leadId, sessionId, provider.info.id) ||
                  (disposition && disposition !== 'running') ||
                  this.messages.get(leadId, message.id)?.delivery !==
                    'dispatching'
                )
                  throw new ConflictException(
                    'The lead changed before delivery.',
                  );
                dispatched = true;
              },
              onAccepted: accepted,
            },
          )
          .then(() => true),
        15000,
        this.lifetime.signal,
      );
      if (
        !result ||
        this.messages.get(leadId, message.id)?.delivery === 'dispatching'
      )
        failed();
    } catch {
      failed();
    }
  }
}
