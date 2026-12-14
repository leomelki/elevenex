import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, desc, eq, gt, lt, or, ne, isNull, sql } from 'drizzle-orm';
import type {
  LeadDetail,
  LeadInput,
  LeadPlanEntry,
  LeadSummary,
} from '@elevenex/shared';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import {
  orchestrators as leads,
  leadMessages,
  orchestratorPlanEntries as entries,
  orchestratorDecisions as decisions,
  orchestratorRules as rules,
  orchestratorLaunches as launches,
  sessionCompletionNotices as notices,
  projects,
  sessions,
  workspaces,
} from '../database/schema/index.js';

import { reportRoute } from './report-route.js';
import { publicLeadDetails } from './public-updates.js';
import type { TaskSetup } from '../tasks/task.types.js';

export function pageWindow(query: { cursor?: string; limit?: number }) {
  const after = query.cursor === undefined ? 0 : Number(query.cursor);
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    (query.cursor !== undefined && String(after) !== query.cursor)
  )
    throw new BadRequestException('Invalid page cursor.');
  return { after, limit: query.limit ?? 24 };
}
export function pageOf<T extends { id: number }>(rows: T[], limit: number) {
  return {
    items: rows.slice(0, limit),
    nextCursor: rows.length > limit ? String(rows[limit - 1].id) : null,
  };
}
export const leadSummaryFields = {
  id: leads.id,
  projectId: leads.projectId,
  repoId: leads.repoId,
  title: leads.title,
  autonomy: leads.autonomy,
  sessionId: leads.sessionId,
  checkoutWorkspaceId: leads.checkoutWorkspaceId,
  thinking: leads.thinking,
  goalCompletedAt: leads.goalCompletedAt,
  startupPending: sql<number>`exists(select 1 from ${launches} where ${launches.key}='lead:' || ${leads.id} and ${launches.state} in ('preparing','dispatching'))`,
  pendingUpdates: sql<number>`(select count(*) from ${notices} where ${notices.orchestratorId}=${leads.id} and ${notices.state} in ('ready','dispatching','accepted','unconfirmed'))`,
  state: leads.state,
  health: leads.health,
  version: leads.version,
  createdAt: leads.createdAt,
  updatedAt: leads.updatedAt,
  // Raw host completions include silent wakes. Only public messages should
  // draw attention to the Lead, and side answers have their own read marker.
  unread: sql<number>`exists(select 1 from ${leadMessages}
    where ${leadMessages.leadId}=${leads.id} and ${leadMessages.side}=0
      and ${leadMessages.rootId} is null and ${leadMessages.author}='lead'
      and ${leadMessages.id}>coalesce(${leads.messagesReadThroughId},0))
    or exists(select 1 from ${leadMessages}
      where ${leadMessages.leadId}=${leads.id} and ${leadMessages.side}=0
        and ${leadMessages.unreadCount}>0)`,
  openDecisions: sql<number>`(select count(*) from ${decisions} where ${decisions.orchestratorId}=${leads.id} and ${decisions.state}='open')`,
  working: sql<number>`(select count(*) from ${entries} where ${entries.orchestratorId}=${leads.id} and ${entries.stage} in ('starting','working'))`,
  ready: sql<number>`(select count(*) from ${entries} where ${entries.orchestratorId}=${leads.id} and ${entries.stage}='ready')`,
  done: sql<number>`(select count(*) from ${entries} where ${entries.orchestratorId}=${leads.id} and ${entries.stage} in ('merged','closed'))`,
  total: sql<number>`(select count(*) from ${entries} where ${entries.orchestratorId}=${leads.id} and ${entries.stage} not in ('released','cancelled'))`,
};
function projectSummary(
  { goalCompletedAt, ...row }: Omit<LeadSummary, 'goalState' | 'caption' | 'unread' | 'startupPending' | 'goalCompletedAt'> & {
    goalCompletedAt: string | null;
    unread: number;
    startupPending: number;
  },
): LeadSummary {
  const goalState =
    row.state !== 'active'
      ? row.state
      : row.openDecisions
        ? 'waiting_on_you'
        : !row.total && !goalCompletedAt
          ? 'planning'
          : row.ready && row.ready + row.done === row.total
            ? 'ready_for_review'
            : 'working';
  const counts = [
    row.openDecisions &&
      `${row.openDecisions} decision${row.openDecisions === 1 ? '' : 's'}`,
    row.working && `${row.working} working`,
    row.ready && `${row.ready} ready for review`,
  ]
    .filter(Boolean)
    .join(' · ');
  const caption =
    row.health === 'failed'
      ? 'Lead error'
      : row.state === 'paused'
        ? 'Paused'
        : row.state === 'done'
          ? 'Goal complete'
          : row.state === 'closed'
            ? 'Closed'
            : goalCompletedAt ? ['Goal complete', counts].filter(Boolean).join(' · ')
            : counts ||
              (row.total
                ? `${row.done} of ${row.total} done`
                : row.startupPending ? 'Starting lead' : 'Planning the work');
  return { ...row, ...(goalCompletedAt ? { goalCompletedAt } : {}), unread: !!row.unread, startupPending: row.state !== 'closed' && !!row.startupPending, goalState, caption };
}

@Injectable()
export class OrchestratorBoard {
  constructor(@Inject(DRIZZLE) readonly db: DrizzleDB) {}
  binding(sessionId: number) {
    const row = this.db
      .select({
        session: sessions,
        entry: entries,
        lead: leads,
        version: workspaces.ownershipVersion,
        base: workspaces.startingCommit,
        checkout: workspaces.path,
      })
      .from(sessions)
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .innerJoin(leads, eq(leads.id, workspaces.ownerOrchestratorId))
      .innerJoin(
        entries,
        and(
          eq(entries.taskId, workspaces.id),
          eq(entries.orchestratorId, leads.id),
          ne(entries.stage, 'released'),
        ),
      )
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.surface, 'session'),
          ne(leads.state, 'closed'),
        ),
      )
      .get();
    if (!row || !row.session.workspaceId || !row.lead.sessionId) return;
    const delegator = row.session.delegatedBySessionId
      ? this.db
          .select({ taskId: sessions.workspaceId })
          .from(sessions)
          .where(eq(sessions.id, row.session.delegatedBySessionId))
          .get()
      : null;
    const route = reportRoute(
      {
        taskId: row.session.workspaceId,
        delegatedBySessionId: row.session.delegatedBySessionId,
      },
      delegator?.taskId ?? null,
      row.lead.sessionId,
    );
    if (route !== row.lead.sessionId) return;
    return row;
  }
  row(id: number) {
    const row = this.db.select().from(leads).where(eq(leads.id, id)).get();
    if (!row) throw new NotFoundException('Lead not found.');
    return row;
  }
  active(id: number) {
    const row = this.row(id);
    if (row.state !== 'active')
      throw new ConflictException('This lead is no longer active.');
    return row;
  }
  forSession(sessionId: number | null) {
    if (!sessionId)
      throw new ConflictException('Use this tool from a lead conversation.');
    const row = this.db
      .select()
      .from(leads)
      .where(eq(leads.sessionId, sessionId))
      .get();
    if (!row || row.state !== 'active')
      throw new ConflictException(
        'This action requires an active lead conversation.',
      );
    return row;
  }
  list(query: LeadInput<'leadsList'>) {
    const { after, limit } = pageWindow(query);
    const closed = query.state === 'closed';
    const anchor =
      closed && after
        ? this.db
            .select({ at: leads.closedAt })
            .from(leads)
            .where(
              and(
                eq(leads.id, after),
                eq(leads.state, 'closed'),
                query.projectId
                  ? eq(leads.projectId, query.projectId)
                  : undefined,
              ),
            )
            .get()
        : undefined;
    if (closed && after && !anchor?.at)
      throw new BadRequestException(
        'The closed lead cursor is no longer available.',
      );
    const rows = this.db
      .select(leadSummaryFields)
      .from(leads)
      .innerJoin(projects, eq(projects.id, leads.projectId))
      .where(
        and(
          closed
            ? anchor?.at
              ? or(
                  lt(leads.closedAt, anchor.at),
                  and(eq(leads.closedAt, anchor.at), lt(leads.id, after)),
                )
              : undefined
            : gt(leads.id, after),
          closed ? eq(leads.state, 'closed') : ne(leads.state, 'closed'),
          eq(projects.hidden, false),
          isNull(projects.archivedAt),
          query.projectId ? eq(leads.projectId, query.projectId) : undefined,
        ),
      )
      .orderBy(
        ...(closed ? [desc(leads.closedAt), desc(leads.id)] : [asc(leads.id)]),
      )
      .limit(limit + 1)
      .all()
      .map(projectSummary);
    return pageOf(rows, limit);
  }
  summary(id: number) {
    // Keep the same join as list(). Drizzle removes table qualifiers from
    // single-table projections, so a correlated lead.id can become the
    // inner message/decision/entry id instead.
    const row = this.db
      .select(leadSummaryFields)
      .from(leads)
      .innerJoin(projects, eq(projects.id, leads.projectId))
      .where(eq(leads.id, id))
      .get();
    if (!row) throw new NotFoundException('Lead not found.');
    return projectSummary(row);
  }
  entries(id: number): LeadPlanEntry[] {
    return this.db
      .select({
        entry: entries,
        ownershipVersion: workspaces.ownershipVersion,
        branch: workspaces.taskBranch,
        baseCommit: workspaces.startingCommit,
      })
      .from(entries)
      .leftJoin(workspaces, eq(workspaces.id, entries.taskId))
      .where(eq(entries.orchestratorId, id))
      .orderBy(asc(entries.position), asc(entries.id))
      .limit(40)
      .all()
      .map(({ entry, ownershipVersion, branch, baseCommit }) => ({
        id: entry.id,
        entryKey: entry.entryKey,
        position: entry.position,
        title: entry.title,
        brief: entry.brief,
        doneWhen: entry.doneWhen,
        reportSpec: entry.reportSpec,
        scope: entry.scope,
        after: entry.after,
        base: entry.base,
        ...(entry.agent ? { agent: entry.agent } : {}),
        origin: entry.origin,
        taskId: entry.taskId,
        agentSessionId: entry.agentSessionId,
        stage: entry.stage,
        queueReason: entry.queueReason,
        lastReport: entry.lastReport,
        ownershipVersion: ownershipVersion ?? 0,
        branch,
        baseCommit,
        ...(entry.pr ? { pr: entry.pr } : {}),
      }));
  }
  rules(leadId: number) {
    this.row(leadId);
    return this.db
      .select({
        id: rules.id,
        leadId: rules.orchestratorId,
        text: rules.text,
        scope: rules.scope,
        fromDecisionId: rules.fromDecisionId,
      })
      .from(rules)
      .where(and(eq(rules.orchestratorId, leadId), isNull(rules.revokedAt)))
      .orderBy(asc(rules.id))
      .limit(20)
      .all();
  }
  detail(id: number): LeadDetail {
    const row = this.row(id);
    const summary = this.summary(id);
    const startup = summary.startupPending && row.state !== 'closed' ? this.startup(id) : undefined;
    const continuing = startup !== undefined && this.db.select({ setup: launches.setup }).from(launches)
      .where(eq(launches.key, `lead:${id}`)).get()?.setup.continuedFrom !== undefined;
    return {
      ...summary,
      ...publicLeadDetails(this.db, id, !!summary.goalCompletedAt),
      goal: row.goal,
      entries: this.entries(id),
      taskLimit: row.taskLimit,
      taskPreset: row.taskPreset,
      leadAgent: row.leadAgent,
      checkoutRef: row.checkoutRef,
      checkoutCommit: row.checkoutCommit,
      checkoutRefreshedAt: row.checkoutRefreshedAt,
      ...(startup ? { startup } : {}),
      budgetUsd: row.budgetCents === null ? null : row.budgetCents / 100,
      spendUsd: row.costMicros === null ? null : row.costMicros / 1000000,
      rulesCount: this.rules(id).length,
      error: row.error,
      newConversation: true,
      ...(continuing ? { continuing } : {}),
    };
  }

  private startup(id: number): LeadDetail['startup'] {
    const launch = this.db.select({ state: launches.state, taskId: launches.taskId, taskState: workspaces.taskState, config: workspaces.taskConfig })
      .from(launches)
      .leftJoin(workspaces, eq(workspaces.id, launches.taskId))
      .where(eq(launches.key, `lead:${id}`))
      .get();
    if (launch?.state === 'dispatching') return 'sending_goal';
    if (launch?.state !== 'preparing') return undefined;
    if (launch.taskId === null) return 'starting_agent';
    if (launch.taskState === 'ready') return 'starting_agent';
    const setup: TaskSetup | null = launch.config ? JSON.parse(launch.config) : null;
    return setup?.preparationStage ?? 'finding_ref';
  }
}
