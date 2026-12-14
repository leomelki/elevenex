import {
  and,
  eq,
  inArray,
  isNull,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  leadMessages,
  leadParallelRequests as requests,
  orchestrators,
  sessions,
  workspaces,
  sessionCompletionNotices as notices,
  orchestratorPlanEntries as entries,
} from '../database/schema/index.js';
import { currentHost } from './host-availability.js';

export type ParallelRequest = typeof requests.$inferSelect;
export const slotStates = ['starting', 'working', 'syncing'] as const;

/** Reserve the assigned worker's outcome for its own request. Questions,
 * approvals and other sessions in the task still reach the primary Lead.
 * If the request fails, its unconsumed report becomes available again. */
export function availableToHost(db: Pick<DrizzleDB, 'select'>) {
  return or(
    isNull(notices.entryId),
    notInArray(notices.kind, ['completed', 'failed']),
    notExists(
      db
        .select({ id: requests.messageId })
        .from(requests)
        .innerJoin(entries, eq(entries.id, requests.entryId))
        .innerJoin(workspaces, eq(workspaces.id, entries.taskId))
        .where(
          and(
            eq(requests.entryId, notices.entryId),
            eq(requests.leadId, notices.orchestratorId),
            eq(requests.hostSessionId, notices.recipientId),
            eq(entries.agentSessionId, notices.sessionId),
            eq(workspaces.ownerOrchestratorId, requests.leadId),
            eq(workspaces.ownershipVersion, notices.ownershipVersion),
            inArray(requests.state, slotStates),
            or(isNull(requests.eventId), eq(requests.eventId, notices.id)),
          ),
        ),
    ),
  );
}

export function withinBudget(lead: typeof orchestrators.$inferSelect) {
  return (
    lead.budgetCents === null ||
    (lead.costMicros ?? 0) < lead.budgetCents * 10000
  );
}

/** Never grant the coordinator ordinary Lead privileges. The row, host and
 * provider session must still agree on every call, including after awaits. */
export function coordinatorFor(
  db: Pick<DrizzleDB, 'select'>,
  sessionId: number,
) {
  const match = db
    .select({ request: requests, lead: orchestrators })
    .from(requests)
    .innerJoin(orchestrators, eq(orchestrators.id, requests.leadId))
    .innerJoin(sessions, eq(sessions.id, requests.sessionId))
    .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .innerJoin(leadMessages, eq(leadMessages.id, requests.messageId))
    .where(
      and(
        eq(requests.sessionId, sessionId),
        inArray(requests.state, ['starting', 'working']),
        eq(leadMessages.leadId, requests.leadId),
        eq(leadMessages.side, false),
        sql`${requests.rootId}=coalesce(${leadMessages.rootId},${leadMessages.id})`,
        eq(leadMessages.author, 'user'),
        inArray(leadMessages.delivery, ['dispatching', 'accepted']),
        eq(sessions.activeAgentProvider, 'codex'),
        eq(sessions.surface, 'session'),
        eq(sessions.status, 'active'),
        eq(sessions.isTemporary, true),
        eq(sessions.repoId, orchestrators.repoId),
        eq(sessions.workspaceId, orchestrators.checkoutWorkspaceId),
        eq(workspaces.checkoutMode, 'directory'),
        isNull(workspaces.archivedAt),
        eq(orchestrators.sessionId, requests.hostSessionId),
      ),
    )
    .get();
  if (
    !match ||
    match.request.phase === 'worker' ||
    !withinBudget(match.lead) ||
    match.lead.turnInterrupted ||
    match.lead.sessionId === sessionId ||
    !currentHost(db, match.lead.id, match.request.hostSessionId, 'codex')
  )
    return;
  const { leadId, messageId, hostSessionId, phase, entryId } = match.request;
  return {
    leadId,
    messageId,
    hostSessionId,
    phase,
    entryId,
    entryKey: 'request-' + messageId,
  };
}
