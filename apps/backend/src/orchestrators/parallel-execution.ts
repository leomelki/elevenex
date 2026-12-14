import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type {
  AgentRuntimeEvent,
  AgentRuntimeProvider,
} from '../agent-runtime/agent-runtime.types.js';
import type { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import type { CodexHistoryService } from '../codex-runtime/codex-history.service.js';
import { latestConversationReply } from '../agent-runtime/conversation-export.service.js';
import {
  leadMessages,
  leadParallelRequests as routes,
  sessions as sessionRows,
  sessionCompletionNotices as notices,
  workspaces,
} from '../database/schema/index.js';
import { record } from '../desktop-workspace/desktop-chat-projection.js';
import { untilSessionDeadline } from '../mcp/tools/session-deadline.js';
import type { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { insertTaskSession } from '../sessions/session-creation.js';
import type { SessionsService } from '../sessions/sessions.service.js';
import type { OrchestratorBoard } from './board.service.js';
import type { OrchestratorDecisions } from './decisions.service.js';
import type { MessageStoreService } from './message-store.service.js';
import {
  coordinatorFor,
  slotStates,
  withinBudget,
  type ParallelRequest,
} from './parallel-identity.js';
import { parallelPrompt, workerOutcome, validWorker } from './parallel-work.js';
import { currentHost } from './host-availability.js';
import { leadCapacity, oldestWorkerHandoff } from './lead-capacity.js';
import { enqueue } from './orchestrator-events.js';

const uncertain =
  'The reply could not be verified. Your message was not resent.';
const interrupted = 'The Lead changed before the reply could be delivered.';
const startupFailed =
  'Codex could not start a restricted session. Check the installed Codex version and permissions.';
const startRejected =
  'Codex rejected the request before starting. Check the Codex version and settings before trying again.';
const reportPending =
  'The task reported, but Codex could not prepare the reply. Open the task to review its result.';
const runTimeout = 10 * 60_000;

/** The deadline detaches our waiter. Release this reader's share of the
 * provider operation too, without cancelling other consumers of the file. */
async function readSavedReply<T>(
  owner: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([owner, deadline.signal]);
  signal.throwIfAborted();
  const result = await untilSessionDeadline(read(signal), 45_000, signal);
  if (result === undefined) deadline.abort();
  return result;
}

/** Once accepted, keep the exact provider operation until it settles or the
 * owner stops it. A long-running native turn is not a failed submission. */
function waitForTurn(
  work: Promise<unknown>,
  signal: AbortSignal,
  accepted: () => boolean,
) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(() => {
      if (!accepted()) done();
    }, runTimeout);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
    void work.then(done, done);
  });
}

/** One native thread, never the canonical thread. A job may take two turns:
 * the initial request and, if it delegated, its own worker's outcome. */
export class ParallelExecution {
  // The registry supplies one Codex event stream. A burst of public messages
  // should not add listeners for every in-flight provider turn.
  private readonly receipts = new Map<
    number,
    { marker: string; accept: (id: string) => void }
  >();
  private readonly receipt = (event: AgentRuntimeEvent) => {
    if (event.type !== 'message_start') return;
    const target = this.receipts.get(event.payload.sessionId);
    if (!target) return;
    const item = record(record(event.payload).item);
    if (
      item.kind === 'user' &&
      typeof item.id === 'string' &&
      typeof item.content === 'string' &&
      item.content.startsWith(target.marker)
    )
      target.accept(item.id);
  };
  private get db() {
    return this.board.db;
  }
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly messages: MessageStoreService,
    private readonly sessions: SessionsService,
    private readonly registry: AgentRuntimeRegistryService,
    private readonly navigation: NavigationEventsService,
    private readonly decisions: OrchestratorDecisions,
  ) {}

  private request(id: number) {
    return this.db.select().from(routes).where(eq(routes.messageId, id)).get();
  }
  private current(row: ParallelRequest) {
    const live = this.request(row.messageId);
    return live &&
      live.token === row.token &&
      live.sessionId === row.sessionId &&
      live.phase === row.phase &&
      slotStates.some((s) => s === live.state)
      ? live
      : undefined;
  }

  fail(row: ParallelRequest, state: 'failed' | 'unconfirmed', reason: string) {
    this.db.transaction(
      (tx) => {
        const current = this.request(row.messageId);
        if (!current || !['waiting', ...slotStates].includes(current.state))
          return;
        const nativeId =
          state === 'unconfirmed' &&
          current.promptId &&
          current.sessionId &&
          current.sessionId !== current.hostSessionId
            ? tx
                .select({ id: sessionRows.codexSessionId })
                .from(sessionRows)
                .where(
                  and(
                    eq(sessionRows.id, current.sessionId),
                    eq(sessionRows.isTemporary, true),
                    eq(sessionRows.activeAgentProvider, 'codex'),
                    eq(
                      sessionRows.workspaceId,
                      this.board.row(row.leadId).checkoutWorkspaceId ?? -1,
                    ),
                  ),
                )
                .get()?.id
            : undefined;
        tx.update(routes)
          .set({
            state,
            reason,
            nativeThreadId: nativeId && nativeId !== '-1' ? nativeId : null,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(routes.messageId, row.messageId))
          .run();
        this.messages.transition(
          row.leadId,
          row.messageId,
          ['queued', 'dispatching', 'accepted'],
          state,
          { error: reason },
        );
        if (current.decisionId)
          this.decisions.withdraw(row.leadId, current.decisionId, reason);
      },
      { behavior: 'immediate' },
    );
    this.navigation.orchestratorChanged(row.leadId);
  }

  /** Reserve a fresh, hidden session and bind it atomically, before startup.
   * It cannot inherit the primary native session, permission mode or history. */
  private allocate(row: ParallelRequest) {
    return this.db.transaction(
      (tx) => {
        const lead = this.board.active(row.leadId);
        if (
          !this.current(row) ||
          !lead.checkoutWorkspaceId ||
          !withinBudget(lead) ||
          !currentHost(tx, row.leadId, row.hostSessionId, 'codex')
        )
          throw new ConflictException();
        const host = tx
          .select({
            selection: sessionRows.agentSelection,
            directory: workspaces.path,
          })
          .from(sessionRows)
          .innerJoin(workspaces, eq(workspaces.id, sessionRows.workspaceId))
          .where(
            and(
              eq(sessionRows.id, row.hostSessionId),
              eq(workspaces.checkoutMode, 'directory'),
            ),
          )
          .get();
        if (!host || (host.selection && host.selection.provider !== 'codex'))
          throw new ConflictException();
        const { sessionId } = insertTaskSession(
          this.db,
          {
            repoId: lead.repoId,
            workspaceId: lead.checkoutWorkspaceId,
            worktreePath: host.directory,
            transcriptWorktreePath: host.directory,
            branchName: '',
            name: 'Parallel Lead request',
            surface: 'session',
            status: 'created',
            isTemporary: true,
            activeAgentProvider: 'codex',
            agentSelection: host.selection ?? lead.leadAgent,
            planMode: false,
          },
          undefined,
          undefined,
        );
        return tx
          .update(routes)
          .set({ sessionId, token: randomUUID() })
          .where(eq(routes.messageId, row.messageId))
          .returning()
          .get();
      },
      { behavior: 'immediate' },
    );
  }

  async process(row: ParallelRequest, recovery: boolean, signal: AbortSignal) {
    if (row.phase === 'worker') {
      const outcome = workerOutcome(this.board, row);
      if (outcome.kind === 'invalid') {
        this.fail(row, 'failed', outcome.reason);
        return;
      }
      if (outcome.kind === 'wait') {
        if (outcome.reason !== row.reason || outcome.taskId !== row.taskId) {
          this.db
            .update(routes)
            .set({
              reason: outcome.reason,
              taskId: outcome.taskId,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(routes.messageId, row.messageId))
            .run();
          this.navigation.orchestratorPreparationChanged(row.leadId);
        }
        return;
      }
      const resumed = this.db.transaction(
        (tx) => {
          const lead = this.board.active(row.leadId);
          if (
            !this.current(row) ||
            !withinBudget(lead) ||
            !leadCapacity(tx, lead).available ||
            (oldestWorkerHandoff(tx) ?? Infinity) < row.messageId
          )
            return;
          return tx
            .update(routes)
            .set({
              phase: 'outcome',
              eventId: outcome.eventId,
              workerId: outcome.workerId,
              taskId: outcome.taskId,
              ownerVersion: outcome.ownerVersion,
              token: randomUUID(),
              promptId: null,
              reason: 'Reviewing the task report.',
              updatedAt: new Date().toISOString(),
            })
            .where(eq(routes.messageId, row.messageId))
            .returning()
            .get();
        },
        { behavior: 'immediate' },
      );
      if (!resumed) return 'blocked';
      row = resumed;
      recovery = false;
    } else if (!recovery) row = this.allocate(row);
    const { sessionId } = row;
    if (!sessionId || !row.token) {
      this.fail(row, 'failed', interrupted);
      return;
    }
    const provider = this.registry.getProvider('codex');
    if (recovery) {
      await this.reconcile(row, provider, signal);
      return;
    }
    const started = await untilSessionDeadline(
      this.sessions.start(sessionId),
      30000,
      signal,
    );
    if (signal.aborted) return;
    if (!started?.success) throw new ConflictException();
    const prompt = parallelPrompt(this.board, this.messages, row);
    const marker = '[Elevenex parallel request ' + row.token + ']';
    let attempted = false;
    let accepted = false;
    let rejected = false;
    let final: { id: string; text: string } | undefined;
    const knownFailure = (live: ParallelRequest) => {
      if (attempted && (!rejected || accepted || live.promptId || final))
        return;
      if (live.phase === 'outcome') return reportPending;
      return attempted ? startRejected : startupFailed;
    };
    const accept = (id?: string) => {
      if (!attempted || signal.aborted) return;
      accepted = true;
      const current = this.current(row);
      if (!current || current.promptId || (!id && current.state === 'working'))
        return;
      this.db.transaction((tx) => {
        tx.update(routes)
          .set({
            state: 'working',
            promptId: id ?? current.promptId,
            reason: current.reason,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(routes.messageId, row.messageId))
          .run();
        this.messages.transition(
          row.leadId,
          row.messageId,
          ['dispatching', 'accepted'],
          'accepted',
          {
            hostSessionId: sessionId,
            promptId: id ?? current.promptId ?? 'claim:' + row.token,
          },
        );
      });
      this.navigation.orchestratorPreparationChanged(row.leadId);
    };
    if (!this.receipts.size) provider.on('event', this.receipt);
    this.receipts.set(sessionId, { marker, accept });
    try {
      await waitForTurn(
        provider.submitPrompt(
          sessionId,
          marker + '\n\n' + prompt,
          undefined,
          undefined,
          {
            waitForCompletion: true,
            queue: false,
            beforeDispatch: (disposition) => {
              signal.throwIfAborted();
              if (
                attempted ||
                (disposition && disposition !== 'running') ||
                !this.current(row) ||
                !coordinatorFor(this.db, sessionId) ||
                !validWorker(this.board, row)
              )
                throw new ConflictException();
              attempted = true;
            },
            onDispatchRejected: () => {
              if (attempted && !signal.aborted) rejected = true;
            },
            onAccepted: (disposition) => {
              if (disposition === 'running') accept();
            },
            onTurnFinal: (id, text) => {
              if (attempted && !signal.aborted && text.trim())
                final = { id, text };
            },
          },
        ),
        signal,
        () => accepted,
      );
      if (signal.aborted) return;
      const live = this.current(row);
      if (!live) return;
      const failure = knownFailure(live);
      if (failure) this.fail(live, 'failed', failure);
      else if (live.entryId && live.promptId && live.phase === 'initial')
        this.finish(live, '');
      else if (final && live.promptId === final.id)
        this.finish(live, final.text);
      else await this.reconcile(live, provider, signal);
    } catch {
      if (signal.aborted) return;
      const live = this.current(row);
      if (!live) return;
      const failure = knownFailure(live);
      this.fail(live, failure ? 'failed' : 'unconfirmed', failure ?? uncertain);
    } finally {
      this.receipts.delete(sessionId);
      if (!this.receipts.size) provider.off('event', this.receipt);
    }
  }

  private async reconcile(
    row: ParallelRequest,
    provider: AgentRuntimeProvider,
    signal: AbortSignal,
  ) {
    if (!row.sessionId) return;
    const sessionId = row.sessionId;
    const session = this.db
      .select({ id: sessionRows.id })
      .from(sessionRows)
      .where(
        and(
          eq(sessionRows.id, sessionId),
          eq(sessionRows.isTemporary, true),
          eq(
            sessionRows.workspaceId,
            this.board.row(row.leadId).checkoutWorkspaceId ?? -1,
          ),
          eq(sessionRows.activeAgentProvider, 'codex'),
        ),
      )
      .get();
    if (!session || sessionId === row.hostSessionId) {
      this.fail(row, 'failed', interrupted);
      return;
    }
    if (row.entryId && row.promptId && row.phase === 'initial') {
      this.finish(row, '');
      return;
    }
    if (row.promptId) {
      this.db
        .update(routes)
        .set({ state: 'syncing', reason: 'Checking the saved reply.' })
        .where(eq(routes.messageId, row.messageId))
        .run();
      this.navigation.orchestratorPreparationChanged(row.leadId);
    }
    // The rollout writer may lag turn completion. Retry only after a read
    // returns empty or fails. A hung read must never spawn concurrent scans.
    for (const delay of [0, 500, 2000]) {
      if (delay)
        await untilSessionDeadline(new Promise<never>(() => {}), delay, signal);
      if (signal.aborted || !this.current(row)) return;
      const result = await readSavedReply(signal, (reader) =>
        provider
          .getHistory(sessionId, { changeDetails: 'summary', signal: reader })
          .then(
            (history) => ({ history }),
            () => null,
          ),
      );
      if (signal.aborted || !this.current(row)) return;
      if (result === undefined) break;
      if (!result) continue;
      const { history } = result;
      const prompt = history.findLast((item) => item.kind === 'user');
      if (!prompt) continue;
      const exact = row.promptId
        ? prompt.id === row.promptId
        : prompt.content?.startsWith(
            '[Elevenex parallel request ' + row.token + ']',
          );
      if (!exact) {
        // During the outcome pass a slow writer can still show the initial turn.
        if (row.phase === 'outcome') continue;
        break;
      }
      const reply = latestConversationReply(history);
      if (!reply?.content?.trim()) continue;
      this.db
        .update(routes)
        .set({ promptId: prompt.id })
        .where(eq(routes.messageId, row.messageId))
        .run();
      this.finish({ ...row, promptId: prompt.id }, reply.content);
      return;
    }
    this.fail(row, 'unconfirmed', uncertain);
  }

  async recheck(
    row: ParallelRequest,
    history: Pick<CodexHistoryService, 'getHistory'>,
    signal: AbortSignal,
  ) {
    if (
      !row.nativeThreadId ||
      !row.promptId ||
      (row.phase === 'initial' && row.entryId)
    )
      return;
    const items = await readSavedReply(signal, (reader) =>
      history.getHistory(row.nativeThreadId, reader),
    );
    if (
      !items ||
      signal.aborted ||
      items.findLast((item) => item.kind === 'user')?.id !== row.promptId
    )
      return;
    const reply = latestConversationReply(items);
    if (reply?.content?.trim()) this.finish(row, reply.content);
  }

  private finish(row: ParallelRequest, text: string) {
    this.db.transaction(
      (tx) => {
        const retired = row.state === 'unconfirmed';
        const live = retired ? this.request(row.messageId) : this.current(row);
        if (!live || !live.promptId || live.promptId !== row.promptId) return;
        if (
          retired &&
          (live.state !== 'unconfirmed' ||
            live.sessionId !== null ||
            !live.nativeThreadId ||
            live.nativeThreadId !== row.nativeThreadId ||
            live.token !== row.token ||
            live.phase !== row.phase)
        )
          return;
        const lead = this.board.row(row.leadId);
        const source = tx
          .select({
            id: leadMessages.id,
            rootId: leadMessages.rootId,
            side: leadMessages.side,
            author: leadMessages.author,
            delivery: leadMessages.delivery,
            sessionId: leadMessages.hostSessionId,
            promptId: leadMessages.promptId,
          })
          .from(leadMessages)
          .where(
            and(
              eq(leadMessages.id, row.messageId),
              eq(leadMessages.leadId, row.leadId),
            ),
          )
          .get();
        if (
          lead.state === 'closed' ||
          lead.turnInterrupted ||
          lead.sessionId !== live.hostSessionId ||
          lead.leadAgent.provider !== 'codex' ||
          !source ||
          (retired
            ? source.delivery !== 'unconfirmed' ||
              source.promptId !== live.promptId ||
              !source.sessionId ||
              source.sessionId === live.hostSessionId
            : source.delivery !== 'dispatching' &&
              (source.delivery !== 'accepted' ||
                source.sessionId !== live.sessionId ||
                (source.promptId !== live.promptId &&
                  source.promptId !== 'claim:' + live.token))) ||
          source.side ||
          source.author !== 'user' ||
          (source.rootId ?? source.id) !== live.rootId ||
          (!retired &&
            !this.db
              .select({ id: sessionRows.id })
              .from(sessionRows)
              .where(
                and(
                  eq(sessionRows.id, row.sessionId!),
                  eq(sessionRows.surface, 'session'),
                  eq(sessionRows.activeAgentProvider, 'codex'),
                  eq(sessionRows.status, 'active'),
                  eq(sessionRows.workspaceId, lead.checkoutWorkspaceId ?? -1),
                  eq(sessionRows.isTemporary, true),
                ),
              )
              .get()) ||
          !validWorker(this.board, live)
        ) {
          if (!retired) this.fail(live, 'failed', interrupted);
          return;
        }
        if (live.phase === 'initial' && live.entryId) {
          tx.update(routes)
            .set({
              phase: 'worker',
              state: 'working',
              updatedAt: new Date().toISOString(),
            })
            .where(eq(routes.messageId, row.messageId))
            .run();
          this.messages.transition(
            row.leadId,
            row.messageId,
            ['dispatching', 'accepted'],
            'accepted',
            { hostSessionId: row.sessionId!, promptId: live.promptId },
          );
          return;
        }
        if (
          !this.messages.transition(
            row.leadId,
            row.messageId,
            retired ? ['unconfirmed'] : ['dispatching', 'accepted'],
            'completed',
            {
              hostSessionId: row.sessionId ?? source.sessionId!,
              promptId: live.promptId,
            },
          )
        )
          throw new ConflictException();
        const result = this.messages.publish({
          leadId: row.leadId,
          rootId: source.rootId ?? undefined,
          requestId: 'parallel-result:' + row.messageId,
          text: text.trim().slice(0, 64000),
        });
        tx.update(routes)
          .set({
            state: 'completed',
            resultId: result.id,
            nativeThreadId: null,
            reason: null,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(routes.messageId, row.messageId))
          .run();
        if (live.eventId)
          tx.update(notices)
            .set({ state: 'consumed', processedAt: new Date().toISOString() })
            .where(
              and(
                eq(notices.id, live.eventId),
                eq(notices.orchestratorId, live.leadId),
                eq(notices.state, 'ready'),
              ),
            )
            .run();
        enqueue(tx, lead, {
          kind: 'parallel_result',
          key: 'parallel-result:' + row.messageId,
          summary:
            'Request #' +
            row.messageId +
            (source.rootId
              ? ' answered in thread #' + source.rootId
              : ' answered in main') +
            ' (reply #' +
            result.id +
            '). ' +
            result.text.slice(0, 320),
        });
      },
      { behavior: 'immediate' },
    );
    this.navigation.orchestratorChanged(row.leadId);
  }
}
