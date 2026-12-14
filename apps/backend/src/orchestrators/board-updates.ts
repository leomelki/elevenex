import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  sql,
} from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import { availableToHost } from './parallel-identity.js';
import {
  orchestratorActivity as activity,
  orchestratorMessages as messages,
  orchestratorPlanEntries as entries,
  sessionCompletionNotices as notices,
  sessions,
  workspaces,
} from '../database/schema/index.js';

export interface BoardWindow {
  beforeEventId?: number;
  afterEventId?: number;
  afterQuestionSessionId?: number;
}

const pageSize = 10;

/** Counts include open conversations that have no current work. Group the
 * observed IDs separately so an idle session is never a capacity estimate. */
export function boardSessionStates(
  db: DrizzleDB,
  leadId: number,
  taskIds: number[],
  observe: (sessionId: number, version: number) => string,
) {
  const grouped = new Map<number, Record<string, number[]>>();
  if (!taskIds.length) return grouped;
  const rows = db
    .select({
      id: sessions.id,
      taskId: workspaces.id,
      version: workspaces.ownershipVersion,
      status: sessions.status,
    })
    .from(workspaces)
    .innerJoin(sessions, eq(sessions.workspaceId, workspaces.id))
    .where(
      and(
        inArray(workspaces.id, taskIds),
        eq(workspaces.ownerOrchestratorId, leadId),
        isNull(workspaces.archivedAt),
        eq(sessions.surface, 'session'),
        ne(sessions.status, 'archived'),
      ),
    )
    .orderBy(desc(sessions.id))
    .limit(200)
    .all();
  for (const row of rows) {
    const state =
      row.status === 'stopped' ? 'stopped' : observe(row.id, row.version);
    const states: Record<string, number[]> = grouped.get(row.taskId) ?? {};
    (states[state] ??= []).push(row.id);
    grouped.set(row.taskId, states);
  }
  return grouped;
}

export function boardFollowUps(
  db: DrizzleDB,
  leadId: number,
  taskIds: number[],
) {
  if (!taskIds.length) return { followUps: [] };
  const rows = db
    .select({
      messageId: messages.id,
      sessionId: messages.sessionId,
      taskId: messages.taskId,
      delivery: messages.state,
      requestId: sql<
        string | null
      >`case when ${messages.fingerprint} like 'lead:%' then substr(${messages.key}, ${('message:' + leadId + ':').length + 1}) end`,
    })
    .from(messages)
    .innerJoin(workspaces, eq(workspaces.id, messages.taskId))
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(
      and(
        inArray(messages.taskId, taskIds),
        eq(messages.orchestratorId, leadId),
        eq(workspaces.ownerOrchestratorId, leadId),
        eq(workspaces.ownershipVersion, messages.ownershipVersion),
        eq(sessions.workspaceId, workspaces.id),
        ne(sessions.status, 'archived'),
        isNull(workspaces.archivedAt),
        inArray(messages.state, ['pending', 'dispatching', 'unconfirmed']),
      ),
    )
    .orderBy(desc(messages.id))
    .limit(41)
    .all();
  return {
    followUps: rows.slice(0, 40),
    ...(rows.length > 40 && { moreFollowUps: true }),
  };
}

/** Seek each (lead, state, id) index range rather than sorting the entire outbox.
 * The shared ID boundary survives a wake changing state between page reads. */
export function boardEvents(
  db: DrizzleDB,
  leadId: number,
  beforeEventId?: number,
  afterEventId?: number,
) {
  const states = [
    'ready',
    'accepted',
    'dispatching',
    'unconfirmed',
    'waiting',
    'consumed',
  ] as const;
  const recent = states
    .flatMap((state) =>
      db
        .select({
          id: notices.id,
          sessionId: notices.sessionId,
          entryKey: entries.entryKey,
          taskId: entries.taskId,
          ownershipVersion: notices.ownershipVersion,
          kind: notices.kind,
          summary: sql<string>`substr(${notices.payload}, 1, 240)`,
          delivered:
            sql<boolean>`${notices.processedAt} is not null or ${notices.state} = 'consumed'`.mapWith(
              Boolean,
            ),
        })
        .from(notices)
        .leftJoin(
          entries,
          and(
            eq(entries.id, notices.entryId),
            eq(entries.orchestratorId, leadId),
          ),
        )
        .where(
          and(
            eq(notices.orchestratorId, leadId),
            eq(notices.state, state),
            availableToHost(db),
            beforeEventId ? lt(notices.id, beforeEventId) : undefined,
            afterEventId ? gt(notices.id, afterEventId) : undefined,
          ),
        )
        .orderBy(desc(notices.id))
        .limit(pageSize + 1)
        .all(),
    )
    .sort((a, b) => b.id - a.id);
  const page = recent.slice(0, pageSize);
  return {
    ...(page.length && { newestEventId: page[0].id }),
    unprocessedEvents: page.filter((row) => !row.delivered),
    recentEvents: page.filter((row) => row.delivered),
    ...(recent.length > pageSize && {
      nextBeforeEventId: page[page.length - 1].id,
    }),
  };
}

/** Pending asks are independent of delivery and event paging. Only a current
 * task owner can act on a native request, even if a stale activity row remains. */
export function boardWorkers(
  db: DrizzleDB,
  leadId: number,
  isWorking: (sessionId: number) => boolean,
  afterQuestionSessionId?: number,
) {
  const owned = and(
    eq(activity.orchestratorId, leadId),
    eq(entries.orchestratorId, leadId),
    ne(entries.stage, 'released'),
    eq(workspaces.ownerOrchestratorId, leadId),
    eq(workspaces.ownershipVersion, activity.ownershipVersion),
    isNull(workspaces.archivedAt),
    eq(sessions.workspaceId, workspaces.id),
    ne(sessions.status, 'archived'),
  );
  const workers = (questions: boolean) =>
    db
      .select({
        sessionId: activity.sessionId,
        entryId: activity.entryId,
        entryKey: entries.entryKey,
        taskId: entries.taskId,
        ownershipVersion: activity.ownershipVersion,
        key: activity.pendingKey,
        ...(questions && {
          eventId: notices.id,
          summary: sql<string | null>`substr(${notices.payload}, 1, 300)`,
        }),
      })
      .from(activity)
      .innerJoin(entries, eq(entries.id, activity.entryId))
      .innerJoin(workspaces, eq(workspaces.id, entries.taskId))
      .innerJoin(sessions, eq(sessions.id, activity.sessionId))
      .leftJoin(
        notices,
        and(
          eq(notices.orchestratorId, leadId),
          eq(
            notices.eventKey,
            sql`${leadId + ':asked:'} || ${activity.pendingKey}`,
          ),
        ),
      );
  const questions = workers(true)
    .where(
      and(
        owned,
        isNotNull(activity.pendingKey),
        afterQuestionSessionId
          ? gt(activity.sessionId, afterQuestionSessionId)
          : undefined,
      ),
    )
    .orderBy(asc(activity.sessionId))
    .limit(41)
    .all();
  const pendingQuestions = questions.slice(0, 40);
  // The board holds 40 entries and supports five Lead conversations per task.
  const active = workers(false)
    .where(and(owned, isNull(activity.pendingKey)))
    .orderBy(desc(activity.sessionId))
    .limit(201)
    .all();
  const working = active.filter((row) => isWorking(row.sessionId));
  return {
    pendingQuestions,
    ...(questions.length > 40 && {
      nextAfterQuestionSessionId: pendingQuestions[39].sessionId,
    }),
    workingSessions: working
      .slice(0, 40)
      .map(({ sessionId, entryKey }) => ({ sessionId, entryKey })),
    ...(working.length > 40 || active.length > 200
      ? { moreWorkingSessions: true }
      : {}),
  };
}
