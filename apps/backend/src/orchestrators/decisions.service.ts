import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  leadOperations,
  type LeadDecision,
  type LeadBrief,
  type LeadInput,
} from '@elevenex/shared';
import {
  orchestratorDecisions as decisions,
  orchestratorBriefs as briefs,
  orchestrators as leads,
  orchestratorPlanEntries as entries,
  orchestratorRules as rules,
  sessionCompletionNotices as notices,
} from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard, pageOf, pageWindow } from './board.service.js';
import { annotateTurn } from './chat-records.js';
import { enqueue, touch } from './orchestrator-events.js';

type DecisionRow = typeof decisions.$inferSelect;
export interface RaiseDecision {
  kind: LeadDecision['kind'];
  approvalAction?: LeadDecision['approvalAction'];
  question: string;
  options: LeadDecision['options'];
  brief:
    | {
        title: string;
        summary: string;
        evidence: LeadBrief['evidence'];
        excerpt?: readonly string[];
      }
    | { briefId: number };
  sourceSessionId?: number;
  entryId?: number;
  pendingActionKey?: string;
  planBatch?: readonly number[];
  escalatedBy?: 'lead' | 'elevenex';
}
@Injectable()
export class OrchestratorDecisions {
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly navigation: NavigationEventsService,
  ) {}
  private get db() {
    return this.board.db;
  }
  private projection() {
    return this.db
      .select({
        row: decisions,
        leadTitle: leads.title,
        projectId: leads.projectId,
        taskId: entries.taskId,
        noticeState: sql<
          string | null
        >`(select ${notices.state} from ${notices} where ${notices.eventKey}=cast(${leads.id} as text)||':answer:'||cast(${decisions.id} as text))`,
      })
      .from(decisions)
      .innerJoin(leads, eq(leads.id, decisions.orchestratorId))
      .leftJoin(entries, eq(entries.id, decisions.entryId));
  }
  private view({
    row,
    leadTitle,
    projectId,
    taskId,
    noticeState,
  }: {
    row: DecisionRow;
    leadTitle: string;
    projectId: number;
    taskId: number | null;
    noticeState: string | null;
  }): LeadDecision {
    return {
      id: row.id,
      leadId: row.orchestratorId,
      leadTitle,
      projectId,
      taskId,
      entryId: row.entryId,
      sourceSessionId: row.sourceSessionId,
      kind: row.kind,
      ...(row.approvalAction ? { approvalAction: row.approvalAction } : {}),
      question: row.question,
      options: row.options,
      state: row.state,
      briefId: row.briefId,
      version: row.version,
      escalatedBy: row.escalatedBy,
      withdrawReason: row.withdrawReason,
      answer: row.answer,
      delivery:
        noticeState === 'consumed'
          ? 'acted'
          : noticeState === 'accepted'
            ? 'sent'
            : 'pending',
      createdAt: row.createdAt,
      answeredAt: row.answeredAt,
    };
  }
  get(id: number) {
    const row = this.projection().where(eq(decisions.id, id)).get();
    if (!row) throw new NotFoundException('Decision not found.');
    return this.view(row);
  }
  list(query: LeadInput<'decisionsList'>) {
    const { after, limit } = pageWindow(query);
    const rows = this.projection()
      .where(
        and(
          gt(decisions.id, after),
          eq(decisions.state, 'open'),
          ne(leads.state, 'closed'),
          query.projectId ? eq(leads.projectId, query.projectId) : undefined,
          query.leadId ? eq(leads.id, query.leadId) : undefined,
        ),
      )
      .orderBy(asc(decisions.id))
      .limit(limit + 1)
      .all()
      .map((row) => this.view(row));
    return pageOf(rows, limit);
  }
  brief(id: number): LeadBrief {
    const b = this.db.select().from(briefs).where(eq(briefs.id, id)).get();
    if (!b) throw new NotFoundException('Brief not found.');
    return {
      id: b.id,
      leadId: b.orchestratorId,
      title: b.title,
      summary: b.summary,
      evidence: b.evidence,
      source: b.source,
      version: b.version,
      ...(b.excerpt ? { excerpt: b.excerpt } : {}),
    };
  }
  writeBrief(
    leadId: number,
    b: Exclude<RaiseDecision['brief'], { briefId: number }>,
    source: string,
  ) {
    // Reuse the public bounds for agent-written and automatically generated evidence alike.
    const value = leadOperations.briefsGet.result({
      ...b,
      source,
      id: 1,
      leadId,
      version: 1,
    });
    return this.db
      .insert(briefs)
      .values({
        orchestratorId: leadId,
        title: value.title,
        summary: value.summary,
        evidence: value.evidence,
        excerpt: value.excerpt,
        source,
      })
      .returning({ id: briefs.id })
      .get().id;
  }
  raise(
    leadId: number,
    input: RaiseDecision,
    placement: 'host' | 'parallel' = 'host',
  ) {
    const id = this.db.transaction(
      (tx) => {
        const lead = this.board.row(leadId);
        if (lead.state === 'closed' || lead.state === 'done')
          throw new ConflictException('This lead is closed.');
        const existing =
          input.pendingActionKey &&
          tx
            .select()
            .from(decisions)
            .where(
              and(
                eq(decisions.pendingActionKey, input.pendingActionKey),
                inArray(decisions.state, ['open', 'drafting']),
              ),
            )
            .get();
        if (
          existing &&
          (existing.orchestratorId !== leadId ||
            existing.sourceSessionId !== (input.sourceSessionId ?? null))
        )
          throw new ConflictException('This pending action changed owner.');
        if (
          !existing &&
          tx
            .select({ id: decisions.id })
            .from(decisions)
            .where(
              and(
                eq(decisions.orchestratorId, leadId),
                inArray(decisions.state, ['open', 'drafting']),
              ),
            )
            .limit(10)
            .all().length >= 10
        )
          throw new ConflictException(
            'Answer or withdraw an open decision first.',
          );
        if (
          new Set(input.options.map((o) => o.label)).size !==
          input.options.length
        )
          throw new BadRequestException('Choices must have distinct labels.');
        const briefId =
          'briefId' in input.brief
            ? input.brief.briefId
            : this.writeBrief(
                leadId,
                input.brief,
                input.escalatedBy === 'elevenex' ? 'Elevenex' : lead.title,
              );
        if (this.brief(briefId).leadId !== leadId)
          throw new BadRequestException('This brief belongs to another lead.');
        const sourceOwnerVersion = input.entryId
          ? this.board.entries(leadId).find((e) => e.id === input.entryId)
              ?.ownershipVersion
          : null;
        const drafting = !!tx
          .select({ draft: briefs.draft })
          .from(briefs)
          .where(eq(briefs.id, briefId))
          .get()?.draft;
        const values = {
          approvalAction: input.approvalAction,
          state: drafting ? ('drafting' as const) : ('open' as const),
          sourceOwnerVersion,
          orchestratorId: leadId,
          kind: input.kind,
          question: input.question,
          options: input.options,
          briefId,
          sourceSessionId: input.sourceSessionId,
          entryId: input.entryId,
          pendingActionKey: input.pendingActionKey,
          planBatch: input.planBatch,
          escalatedBy: input.escalatedBy ?? ('lead' as const),
        };
        touch(tx, leadId);
        if (existing) {
          tx.update(decisions)
            .set({ ...values, version: existing.version + 1 })
            .where(eq(decisions.id, existing.id))
            .run();
          return existing.id;
        }
        return tx
          .insert(decisions)
          .values(values)
          .returning({ id: decisions.id })
          .get().id;
      },
      { behavior: 'immediate' },
    );
    this.navigation.orchestratorChanged(leadId, true);
    const host = this.board.row(leadId);
    if (
      placement === 'host' &&
      host.sessionId &&
      input.escalatedBy !== 'elevenex'
    )
      annotateTurn(this.db, host.sessionId, { decisionId: id, notable: true });
    return this.get(id);
  }
  answer(input: LeadInput<'decisionsAnswer'>) {
    const { choice, note, delegated, remember } = input;
    const answer = { choice, note, delegated, remember };
    const result = this.db.transaction(
      (tx) => {
        const d = tx
          .select()
          .from(decisions)
          .where(eq(decisions.id, input.decisionId))
          .get();
        if (!d) throw new NotFoundException('Decision not found.');
        if (
          d.answerRequestId === input.requestId &&
          d.answer &&
          JSON.stringify(d.answer) === JSON.stringify(answer)
        )
          return 'answered' as const;
        if (d.state !== 'open' || d.version !== input.expectedVersion)
          return 'conflict' as const;
        if (d.kind !== 'question' && (delegated || remember))
          throw new BadRequestException(
            'This decision needs your explicit answer.',
          );
        if (
          (d.kind === 'approval' && !['approve', 'decline'].includes(choice)) ||
          (d.kind === 'plan' && !['start', 'change'].includes(choice)) ||
          (!choice.trim() && !delegated)
        )
          throw new BadRequestException('Choose an answer first.');
        const lead = this.board.row(d.orchestratorId);
        const now = new Date().toISOString();
        tx.update(decisions)
          .set({
            state: 'answered',
            answer,
            sourceDelivery:
              d.sourceSessionId &&
              d.pendingActionKey?.startsWith('session:') &&
              !delegated
                ? 'pending'
                : null,
            answerRequestId: input.requestId,
            answeredAt: now,
            version: d.version + 1,
          })
          .where(eq(decisions.id, d.id))
          .run();
        if (
          d.kind === 'approval' &&
          d.pendingActionKey === `budget:${lead.id}:${lead.budgetCents}` &&
          choice === 'approve' &&
          lead.budgetCents !== null
        ) {
          tx.update(leads)
            .set({
              state: 'active',
              budgetCents: Math.max(100, lead.budgetCents * 2),
            })
            .where(eq(leads.id, lead.id))
            .run();
        }
        if (d.kind === 'plan' && d.planBatch?.length) {
          tx.update(entries)
            .set(
              choice === 'start'
                ? { approved: true, queueReason: null, stage: 'queued' }
                : { approved: false, queueReason: null, stage: 'planned' },
            )
            .where(
              and(
                eq(entries.orchestratorId, lead.id),
                inArray(entries.id, [...d.planBatch]),
                inArray(entries.stage, ['queued', 'planned']),
              ),
            )
            .run();
        }
        enqueue(tx, lead, {
          kind: 'decision_answered',
          key: `answer:${d.id}`,
          summary: `Decision #${d.id}: ${d.question}\n${delegated ? 'Use your judgment' : choice}${note ? ' · ' + note : ''}${remember ? ' · Remember this preference with add_rule.' : ''}`,
        });
        touch(tx, lead.id);
        return 'answered' as const;
      },
      { behavior: 'immediate' },
    );
    this.navigation.orchestratorChanged(
      this.get(input.decisionId).leadId,
      true,
    );
    return { status: result, decision: this.get(input.decisionId) };
  }
  withdraw(leadId: number, id: number, reason: string) {
    const d = this.get(id);
    if (d.leadId !== leadId)
      throw new ConflictException('Decision belongs to another lead.');
    if (d.state === 'open' || d.state === 'drafting') {
      this.db.transaction((tx) => {
        const batch = tx
          .select({ ids: decisions.planBatch })
          .from(decisions)
          .where(eq(decisions.id, id))
          .get()?.ids;
        if (batch?.length)
          tx.update(entries)
            .set({ stage: 'planned', approved: false, queueReason: null })
            .where(
              and(
                inArray(entries.id, [...batch]),
                eq(entries.orchestratorId, leadId),
                eq(entries.queueReason, 'needs_approval'),
              ),
            )
            .run();
        tx.update(decisions)
          .set({
            state: 'withdrawn',
            withdrawReason: reason,
            version: d.version + 1,
          })
          .where(eq(decisions.id, id))
          .run();
        enqueue(tx, this.board.row(leadId), {
          kind: 'decision_withdrawn',
          key: `withdraw:${id}`,
          summary: `Decision #${id} withdrawn: ${reason}`,
        });
        touch(tx, leadId);
      });
      this.navigation.orchestratorChanged(leadId, true);
    }
    return this.get(id);
  }
  addRule(leadId: number, decisionId: number, text: string, scope: string) {
    const d = this.get(decisionId);
    if (d.leadId !== leadId || d.kind !== 'question' || !d.answer?.remember)
      throw new ConflictException('This answer did not authorize a rule.');
    if (this.board.rules(leadId).length >= 20)
      throw new ConflictException('Revoke an existing rule first.');
    this.db
      .insert(rules)
      .values({
        orchestratorId: leadId,
        fromDecisionId: decisionId,
        text,
        scope,
      })
      .onConflictDoNothing()
      .run();
    this.navigation.orchestratorChanged(leadId);
    return this.board.rules(leadId);
  }
  revoke(leadId: number, id: number) {
    const row = this.db
      .update(rules)
      .set({ revokedAt: new Date().toISOString() })
      .where(
        and(
          eq(rules.id, id),
          eq(rules.orchestratorId, leadId),
          isNull(rules.revokedAt),
        ),
      )
      .returning({ id: rules.id })
      .get();
    if (!row) throw new NotFoundException('Rule not found.');
    this.navigation.orchestratorChanged(leadId);
    return { accepted: true };
  }
}
