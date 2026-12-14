import type {
  LeadMessage,
  LeadMessagePage,
  LeadMessagesInput,
  LeadSendMessageInput,
} from '@elevenex/shared';
import { and, eq, inArray, ne, isNull, or, asc } from 'drizzle-orm';
import {
  leadMessages as messages,
  leadParallelRequests as routes,
  orchestrators,
  workspaces,
} from '../database/schema/index.js';
import type { OrchestratorBoard } from './board.service.js';
import type { MessageStoreService } from './message-store.service.js';
import { currentHost, hasHumanInput } from './host-availability.js';
import { latestLeadTurn } from './chat-records.js';
import { leadCapacity, oldestWorkerHandoff } from './lead-capacity.js';
import {
  slotStates,
  withinBudget,
  type ParallelRequest,
} from './parallel-identity.js';

type Lead = typeof orchestrators.$inferSelect;
const ordered = 'Waiting for the previous reply in this thread.';

/** Routing is decided in the same writer transaction as the user post.
 * Reopening the app or retrying a request ID cannot silently reroute a send. */
export class ParallelRouting {
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly store: MessageStoreService,
  ) {}
  private get db() {
    return this.board.db;
  }
  private supported(lead: Lead) {
    if (
      lead.leadAgent.provider !== 'codex' ||
      !lead.sessionId ||
      !lead.checkoutWorkspaceId ||
      lead.state !== 'active' ||
      lead.turnInterrupted ||
      !withinBudget(lead)
    )
      return false;
    return (
      this.db
        .select({ mode: workspaces.checkoutMode })
        .from(workspaces)
        .where(eq(workspaces.id, lead.checkoutWorkspaceId))
        .get()?.mode === 'directory' &&
      currentHost(this.db, lead.id, lead.sessionId, 'codex')
    );
  }
  private busy(lead: Lead) {
    const turn = lead.sessionId
      ? latestLeadTurn(this.db, lead.sessionId)
      : undefined;
    return (
      lead.thinking ||
      !!(turn?.delivery && !turn.delivery.completed) ||
      hasHumanInput(this.db, lead.id, true) ||
      !!this.db
        .select({ id: routes.messageId })
        .from(routes)
        .where(
          and(
            eq(routes.leadId, lead.id),
            inArray(routes.state, ['waiting', ...slotStates]),
          ),
        )
        .limit(1)
        .get()
    );
  }
  // Read only unresolved public IDs, bounded by MessageStore's pending limit.
  // An unconfirmed main-host turn may still reconcile. A retired independent
  // request is terminal and must never be resubmitted by a later follow-up.
  private oldestByRoot(leadId: number) {
    const rows = this.db
      .select({ id: messages.id, root: messages.rootId })
      .from(messages)
      .leftJoin(routes, eq(routes.messageId, messages.id))
      .where(
        and(
          eq(messages.leadId, leadId),
          eq(messages.side, false),
          eq(messages.author, 'user'),
          inArray(messages.delivery, [
            'queued',
            'dispatching',
            'accepted',
            'unconfirmed',
          ]),
          or(ne(messages.delivery, 'unconfirmed'), isNull(routes.messageId)),
        ),
      )
      .limit(100)
      .all();
    const first = new Map<number, number>();
    for (const row of rows) {
      const key = row.root ?? row.id;
      first.set(key, Math.min(first.get(key) ?? row.id, row.id));
    }
    return first;
  }
  send(input: LeadSendMessageInput, automatic: boolean): LeadMessage {
    return this.db.transaction(
      (tx) => {
        const lead = this.board.row(input.leadId);
        const prior = tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.leadId, input.leadId),
              eq(messages.author, 'user'),
              eq(messages.requestId, input.requestId),
            ),
          )
          .get();
        const eligible =
          !prior &&
          automatic &&
          !input.side &&
          this.supported(lead) &&
          this.busy(lead);
        const row = this.store.send(input);
        if (row.side) return row;
        if (eligible && lead.sessionId)
          tx.insert(routes)
            .values({
              messageId: row.id,
              rootId: row.rootId ?? row.id,
              leadId: lead.id,
              hostSessionId: lead.sessionId,
              state: 'waiting',
              reason:
                input.rootId &&
                this.oldestByRoot(lead.id).get(input.rootId) !== row.id
                  ? ordered
                  : null,
            })
            .run();
        const route = tx
          .select()
          .from(routes)
          .where(eq(routes.messageId, row.id))
          .get();
        return this.decorate(row, route);
      },
      { behavior: 'immediate' },
    );
  }

  /** At most 100 unresolved public messages per Lead. An earlier blocked
   * thread never prevents an independent eligible thread from starting. */
  claim(lead: Lead) {
    const rows: ParallelRequest[] = [];
    let updated = false,
      blocked = false;
    if (!this.supported(lead)) return { rows, updated, blocked };
    return this.db.transaction(
      (tx) => {
        const capacity = leadCapacity(tx, lead);
        const handoff = capacity.available ? oldestWorkerHandoff(tx) : null;
        const first = this.oldestByRoot(lead.id);
        const waiting = tx
          .select()
          .from(routes)
          .where(and(eq(routes.leadId, lead.id), eq(routes.state, 'waiting')))
          .orderBy(asc(routes.messageId))
          .limit(100)
          .all();
        for (const row of waiting) {
          const inOrder = first.get(row.rootId) === row.messageId;
          if (
            !inOrder ||
            !capacity.available ||
            (handoff && handoff < row.messageId)
          ) {
            if (inOrder) blocked = true;
            const reason = !inOrder
              ? ordered
              : 'Waiting for other work to finish.';
            if (reason !== row.reason) {
              tx.update(routes)
                .set({ reason, updatedAt: new Date().toISOString() })
                .where(eq(routes.messageId, row.messageId))
                .run();
              updated = true;
            }
            continue;
          }
          if (
            !this.store.transition(
              lead.id,
              row.messageId,
              ['queued'],
              'dispatching',
            )
          )
            continue;
          rows.push(
            tx
              .update(routes)
              .set({
                state: 'starting',
                hostSessionId: lead.sessionId!,
                reason: null,
                updatedAt: new Date().toISOString(),
              })
              .where(
                and(
                  eq(routes.messageId, row.messageId),
                  eq(routes.state, 'waiting'),
                ),
              )
              .returning()
              .get(),
          );
          capacity.available--;
        }
        return { rows, updated, blocked };
      },
      { behavior: 'immediate' },
    );
  }

  project(
    leadId: number,
    input: LeadMessagesInput,
    page: LeadMessagePage,
  ): LeadMessagePage {
    if (input.view === 'side' || page.root?.side) return page;
    const ids = [
      ...page.messages.map((row) => row.id),
      ...(page.root ? [page.root.id] : []),
    ];
    const byId = new Map<number, ParallelRequest>();
    if (ids.length)
      for (const route of this.db
        .select()
        .from(routes)
        .where(
          and(
            eq(routes.leadId, leadId),
            or(inArray(routes.messageId, ids), inArray(routes.resultId, ids)),
          ),
        )
        .all()) {
        byId.set(route.messageId, route);
        if (route.resultId) byId.set(route.resultId, route);
      }
    const project = (row: LeadMessage) => this.decorate(row, byId.get(row.id));
    return {
      ...page,
      messages: page.messages.map(project),
      ...(page.root && { root: project(page.root) }),
    };
  }

  private decorate(row: LeadMessage, route?: ParallelRequest): LeadMessage {
    if (
      !route ||
      row.side ||
      route.leadId !== row.leadId ||
      row.rootId !== (route.messageId === route.rootId ? null : route.rootId)
    )
      return row;
    const source = row.author === 'user' && row.id === route.messageId;
    if (!source && (row.author !== 'lead' || row.id !== route.resultId))
      return row;
    const response = {
      sourceMessageId: route.messageId,
      ...(source &&
        route.state === 'completed' &&
        route.resultId &&
        route.resultId > row.id && { resultMessageId: route.resultId }),
      ...(route.taskId && { taskId: route.taskId }),
    };
    if (!source || route.state === 'completed' || route.state === 'failed')
      return { ...row, response };
    const phase =
      route.state === 'waiting' || route.state === 'starting'
        ? 'waiting'
        : route.state === 'working'
          ? 'active'
          : route.state;
    return {
      ...row,
      response,
      progress: {
        phase,
        updatedAt: route.updatedAt,
        ...(route.reason &&
          (phase === 'active' &&
          (route.phase === 'outcome' ||
            (route.phase === 'initial' && !route.entryId))
            ? { milestone: route.reason.slice(0, 240) }
            : { reason: route.reason })),
      },
    };
  }
}
