import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import type {
  LeadMarkReadInput,
  LeadMessage,
  LeadMessagesInput,
  LeadSendMessageInput,
} from '@elevenex/shared';
import { and, asc, eq, gt, ne } from 'drizzle-orm';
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
  boundHumanTurn,
  markReplySyncing,
  pendingHostWork,
  quarantineWake,
  recoverPrompt,
  type HostWork,
} from './lead-turn-recovery.js';
import { LeadReplyRecovery } from './lead-reply-recovery.js';
import { currentHost, hostAvailable } from './host-availability.js';
import { buildLeadPrompt } from './lead-context.js';
import { priorLinkedResults } from './lead-thread-results.js';
import {
  withLeadProgress,
  withPrimaryResponses,
} from './lead-message-progress.js';
import { LeadParallelService } from './lead-parallel.service.js';
import { LeadPublications } from './lead-publications.service.js';
import { MessageStoreService } from './message-store.service.js';
import { SideDelivery } from './side-delivery.service.js';

const unknownDelivery =
  'Delivery is unconfirmed. Check status or open the original conversation.';
// Transient provider flushes often settle quickly. Two later checks cover
// delayed persistence without polling a large transcript for the life of a Lead.
const replyRetryDelays = [500, 1000, 2000, 15_000, 60_000];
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
  private readonly checks = new Map<number, Promise<void>>();
  private readonly releases = new Map<number, Promise<void>>();
  private readonly replies = new LeadReplyRecovery((id) => this.schedule(id));
  private readonly parallelSettled = ({ leadId }: { leadId: number }) =>
    this.schedule(leadId);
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
    @Optional()
    @Inject(LeadParallelService)
    private readonly parallel?: Pick<
      LeadParallelService,
      'send' | 'project' | 'schedule' | 'cancel' | 'recheck'
    >,
  ) {}

  page(input: LeadMessagesInput) {
    const lead = this.board.row(input.leadId);
    this.messages.seed(lead.id, lead.goal);
    const page = {
      ...this.messages.page(input),
      sideAvailable: lead.state === 'active' && this.side.available(lead.id),
    };
    if (input.view === 'side' || page.root?.side) return page;
    const projected = this.parallel?.project(lead.id, input, page) ?? page;
    return withLeadProgress(
      this.db,
      lead,
      withPrimaryResponses(this.db, lead.id, projected),
    );
  }
  /** Explicit viewer action only. Page navigation and live refreshes never
   * initiate recovery. An exact source is required even if its cursor was valid. */
  async checkDelivery(input: LeadMessagesInput) {
    const page = this.page(input);
    const message = page.messages[0];
    if (
      !message ||
      message.id !== input.checkMessageId ||
      message.author !== 'user' ||
      message.side ||
      message.rootId !== (input.rootId ?? null)
    )
      throw new ConflictException('This message is no longer available.');
    if (
      this.stopped ||
      message.progress?.phase === 'active' ||
      (message.delivery !== 'accepted' && message.delivery !== 'unconfirmed')
    )
      return page;
    let checking = this.checks.get(message.id);
    if (!checking) {
      checking = this.checkReceipt(message).finally(() =>
        this.checks.delete(message.id),
      );
      this.checks.set(message.id, checking);
    }
    await checking;
    return this.stopped ? page : this.page(input);
  }

  private async checkReceipt(message: LeadMessage) {
    const { leadId, id } = message;
    let revision = this.navigation.revision;
    let leadsRevision = this.navigation.leadsRevision;
    if (message.response) {
      if (
        message.delivery !== 'unconfirmed' ||
        !this.parallel?.recheck(leadId, id)
      )
        return;
    } else {
      const sessionId = message.progress?.sessionId;
      if (
        !sessionId ||
        pendingHostWork(this.db, leadId, sessionId)?.active?.id !== id
      )
        return;
      this.replies.requestCheck(leadId);
      this.schedule(leadId);
    }
    // Let a fast reconciliation update even an anchored historical page.
    // A longer one continues under engine ownership and invalidates on finish.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 1500);
    const signal = AbortSignal.any([deadline.signal, this.lifetime.signal]);
    try {
      while (!signal.aborted) {
        await this.navigation.wait(revision, signal);
        if (signal.aborted) return;
        revision = this.navigation.revision;
        if (leadsRevision === this.navigation.leadsRevision) continue;
        leadsRevision = this.navigation.leadsRevision;
        const current = this.messages.get(leadId, id);
        if (!current || current.delivery !== message.delivery) return;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  markRead(input: LeadMarkReadInput) {
    this.messages.markRead(input);
    this.navigation.orchestratorPreparationChanged(input.leadId);
  }
  send(input: LeadSendMessageInput, autoParallel = true) {
    const lead = this.board.row(input.leadId);
    if (lead.state !== 'active' && lead.state !== 'paused')
      throw new ConflictException('This lead is closed.');
    const root = input.rootId
      ? this.messages.get(lead.id, input.rootId)
      : undefined;
    if (
      input.rootId &&
      (!root ||
        root.rootId !== null ||
        (input.side !== undefined && input.side !== root.side))
    )
      throw new ConflictException('Choose a thread in this Lead.');
    const side = root?.side ?? input.side;
    if (side && (lead.state !== 'active' || !this.side.available(lead.id)))
      throw new ConflictException(
        'Side questions are unavailable for this lead.',
      );
    this.messages.seed(lead.id, lead.goal);
    const message =
      !side && this.parallel
        ? this.parallel.send(input, autoParallel)
        : this.messages.send(input);
    this.navigation.orchestratorPreparationChanged(lead.id);
    if (message.delivery === 'queued') {
      if (message.side) this.side.start(lead.id);
      else this.schedule(lead.id);
    }
    return message;
  }

  async onApplicationBootstrap() {
    if (this.parallel)
      this.sessions.on('lead-parallel-settled', this.parallelSettled);
    // Nest must not accept new dispatches while a later recovery page is
    // still classifying pre-restart claims as interrupted.
    await this.recover();
  }
  onModuleDestroy() {
    this.lifetime.abort();
    if (this.parallel)
      this.sessions.off('lead-parallel-settled', this.parallelSettled);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.dirty.clear();
    this.retries.clear();
    this.replies.dispose();
    this.checks.clear();
    this.releases.clear();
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
    this.parallel?.schedule(leadId);
    this.schedule(leadId);
  }
  close(leadId: number) {
    this.releases.delete(leadId);
    this.replies.forget(leadId);
    this.parallel?.cancel(leadId, 'close');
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
    this.releases.delete(leadId);
    this.replies.forget(leadId);
    this.parallel?.cancel(leadId, 'stop');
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
    if (this.stopped) return false;
    const attempt = this.retries.get(leadId) ?? 0;
    const delay = replyRetryDelays[attempt];
    if (delay === undefined) return false;
    if (attempt >= 3) {
      // Recheck even a lost acknowledgement after prolonged storage trouble.
      // This is a read retry only. Never return the claim to queued.
      const sessionId = this.db
        .select({ sessionId: leads.sessionId })
        .from(leads)
        .where(and(eq(leads.id, leadId), ne(leads.state, 'closed')))
        .get()?.sessionId;
      if (!sessionId || !pendingHostWork(this.db, leadId, sessionId)?.active)
        return false;
    }
    this.retries.set(leadId, attempt + 1);
    this.schedule(leadId, delay);
    return true;
  }

  private async pump(leadId: number) {
    const lead = this.board.row(leadId);
    if (lead.state === 'active') this.parallel?.schedule(leadId);
    const sessionId = lead.sessionId;
    if (!sessionId || lead.state === 'closed') {
      this.releases.delete(leadId);
      this.replies.forget(leadId);
      this.retries.delete(leadId);
      return;
    }
    const pending = pendingHostWork(this.db, leadId, sessionId);
    if (!pending?.active) this.replies.forget(leadId);
    else if (this.replies.waitingForEvidence(leadId, sessionId, pending.active))
      return;
    if (!pending && !this.messages.next(leadId)) {
      this.retries.delete(leadId);
      return;
    }
    if (
      pending?.active &&
      pending.active.delivery !== 'accepted' &&
      boundHumanTurn(pending) &&
      this.messages.transition(
        leadId,
        pending.active.id,
        ['dispatching', 'unconfirmed'],
        'accepted',
      )
    )
      this.navigation.orchestratorPreparationChanged(leadId);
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
    // Saving changes can outlive the visible turn. Claiming the next message
    // now would send it to the provider's own queue and fail our dispatch fence.
    const release = provider.pendingTurnRelease?.(sessionId);
    if (release) {
      if (this.releases.get(leadId) !== release) {
        this.releases.set(leadId, release);
        const resume = () => {
          if (this.releases.get(leadId) !== release) return;
          this.releases.delete(leadId);
          this.schedule(leadId);
        };
        void release.then(resume, resume);
      }
      return;
    }
    this.releases.delete(leadId);
    const current = this.board.row(leadId);
    if (
      current.sessionId !== sessionId ||
      current.state === 'closed' ||
      current.leadAgent.provider !== lead.leadAgent.provider
    )
      return;
    const work = pendingHostWork(this.db, leadId, sessionId);
    // An event may have replaced the observed turn during the runtime read.
    if (
      work?.turn?.id !== pending?.turn?.id ||
      work?.active?.id !== pending?.active?.id
    ) {
      this.schedule(leadId);
      return;
    }
    if (work && !(await this.settle(work, provider, failed))) return;
    // Completing a primary request can release a same-thread follow-up that
    // was still fenced when the auxiliary scheduler first ran.
    if (work?.active) this.parallel?.schedule(leadId);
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

  private settleHuman(
    work: HostWork,
    provider: AgentRuntimeProvider,
    failed: boolean,
  ): boolean {
    const { leadId, sessionId, active } = work;
    if (!active) return false;
    const bound = boundHumanTurn(work);
    if (bound?.delivery?.postId && !failed) {
      this.replies.forget(leadId);
      return this.publications.finish(bound, undefined);
    }
    if (markReplySyncing(this.db, work))
      this.navigation.orchestratorPreparationChanged(leadId);
    const evidence = this.replies.take(leadId, sessionId, active, provider);
    if (evidence === undefined) return false;
    if (evidence) {
      // Missing live message_start: only the private token of this very
      // claim can restore its native identity. Never match on visible text.
      if (!bound && active.promptId?.startsWith('claim:')) {
        recoverPrompt(this.db, work, evidence.prompt);
        this.navigation.orchestratorPreparationChanged(leadId);
      }
      const refreshed = pendingHostWork(this.db, leadId, sessionId);
      const turn = refreshed && boundHumanTurn(refreshed);
      if (
        turn &&
        turn.delivery?.messageId === active.id &&
        turn.promptId === evidence.prompt.id
      ) {
        // A settled, matching turn can deliberately return just a plan,
        // decision or handoff. A replaceable progress line is never a reply.
        const hasPublication =
          turn.delivery.milestone ||
          Object.keys(turn.cards).some((key) => key !== 'leadUpdate');
        if (evidence.answer || failed || hasPublication)
          return this.publications.finish(
            turn,
            evidence.answer,
            failed ? 'The lead turn failed.' : undefined,
          );
        if (markReplySyncing(this.db, refreshed))
          this.navigation.orchestratorPreparationChanged(leadId);
      }
    }
    // Missing, partial, unrelated or unreadable history is never evidence
    // of failed submission, nor authorization to publish another final.
    if (!this.retry(leadId)) this.replies.pause(leadId, sessionId, active);
    return false;
  }

  private async settle(
    work: HostWork,
    provider: AgentRuntimeProvider,
    failed: boolean,
  ): Promise<boolean> {
    const { leadId, sessionId, turn, unfinished, active, wake, launch } = work;
    if (active) return this.settleHuman(work, provider, failed);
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
    // Launch and wake recovery also share the transcript with Activity.
    const deadline = new AbortController();
    const signal = AbortSignal.any([this.lifetime.signal, deadline.signal]);
    const history = await untilSessionDeadline(
      provider.getHistory(sessionId, { changeDetails: 'summary', signal }),
      5000,
      signal,
    ).catch(() => undefined);
    if (!history) deadline.abort();
    if (this.stopped || this.board.row(leadId).sessionId !== sessionId)
      return false;
    if (!history && this.retry(leadId)) return false;
    const index = history?.findLastIndex((item) => item.kind === 'user') ?? -1;
    const prompt = history?.[index];
    if (prompt && recoverPrompt(this.db, work, prompt))
      this.navigation.orchestratorChanged(leadId);
    const bound = this.publications.latest(sessionId);
    if (bound?.delivery && !bound.delivery.completed) {
      // A late launch or wake read is never evidence for a new human claim.
      if (bound.delivery.messageId) return false;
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
    if (wake?.state === 'accepted') {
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
      rootAnswer:
        thread?.root?.author === 'user'
          ? this.messages.rootAnswer(leadId, thread.root.id)
          : undefined,
      replies: [
        ...(thread?.messages ?? []),
        ...priorLinkedResults(this.db, message),
      ],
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
              onTurnFinal: (promptId, text) => {
                if (this.stopped || !text.trim()) return;
                try {
                  const work = pendingHostWork(this.db, leadId, sessionId);
                  const turn = work && boundHumanTurn(work);
                  if (
                    turn?.promptId === promptId &&
                    turn.delivery?.messageId === message.id &&
                    this.publications.finish(turn, text)
                  ) {
                    this.replies.forget(leadId);
                    this.retries.delete(leadId);
                    this.parallel?.schedule(leadId);
                  }
                } catch (error) {
                  // Publication failure must not change the provider's outcome.
                  // The durable native receipt is still recoverable on settlement.
                  this.log.warn(error);
                }
              },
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
