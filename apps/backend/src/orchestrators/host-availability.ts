import { and, asc, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  leadMessages,
  leadParallelRequests,
  orchestrators,
  orchestratorLaunches,
  orchestratorTurns,
  sessionCompletionNotices,
  sessions,
  workspaces,
} from '../database/schema/index.js';

// Native harnesses can surface a rejected beforeDispatch callback as their
// last error. This expected cancellation should not show a failed Lead.
export const DEFERRED_LEAD_WAKE =
  'A human message is waiting. The lead update was deferred.';

/** Recheck the live host at the provider's final dispatch boundary. */
export function currentHost(
  db: Pick<DrizzleDB, 'select'>,
  leadId: number,
  sessionId: number,
  provider: string,
) {
  const host = db
    .select({
      preset: orchestrators.leadAgent,
      provider: sessions.activeAgentProvider,
    })
    .from(orchestrators)
    .innerJoin(sessions, eq(sessions.id, orchestrators.sessionId))
    .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .where(
      and(
        eq(orchestrators.id, leadId),
        eq(orchestrators.state, 'active'),
        eq(sessions.id, sessionId),
        eq(sessions.status, 'active'),
        eq(sessions.surface, 'session'),
        eq(workspaces.id, orchestrators.checkoutWorkspaceId),
        eq(workspaces.role, 'lead_checkout'),
        eq(workspaces.taskState, 'ready'),
        eq(workspaces.linkStatus, 'linked'),
        isNull(workspaces.archivedAt),
        isNull(workspaces.taskFinishRequest),
      ),
    )
    .get();
  return host?.preset.provider === provider && host.provider === provider;
}

/** A queued main note waits for earlier parallel work. A queued reply waits
 * only for its root. Do not let a blocked note also prevent a worker's
 * approval wake from reaching the primary Lead. */
export function waitsForParallel(
  db: Pick<DrizzleDB, 'select'>,
  leadId: number,
  post: { id: number; rootId: number | null },
) {
  return !!db
    .select({ id: leadParallelRequests.messageId })
    .from(leadParallelRequests)
    .where(
      and(
        eq(leadParallelRequests.leadId, leadId),
        lt(leadParallelRequests.messageId, post.id),
        post.rootId ? eq(leadParallelRequests.rootId, post.rootId) : undefined,
        inArray(leadParallelRequests.state, [
          'waiting',
          'starting',
          'working',
          'syncing',
        ]),
      ),
    )
    .limit(1)
    .get();
}

export function hasHumanInput(
  db: Pick<DrizzleDB, 'select'>,
  leadId: number,
  includeQueued: boolean,
) {
  const first = db
    .select({
      id: leadMessages.id,
      rootId: leadMessages.rootId,
      delivery: leadMessages.delivery,
    })
    .from(leadMessages)
    .leftJoin(
      leadParallelRequests,
      eq(leadParallelRequests.messageId, leadMessages.id),
    )
    .where(
      and(
        isNull(leadParallelRequests.messageId),
        eq(leadMessages.leadId, leadId),
        eq(leadMessages.side, false),
        inArray(
          leadMessages.delivery,
          includeQueued
            ? ['queued', 'dispatching', 'accepted', 'unconfirmed']
            : ['dispatching', 'accepted', 'unconfirmed'],
        ),
      ),
    )
    .orderBy(
      sql`case when ${leadMessages.delivery}='queued' then 1 else 0 end`,
      asc(leadMessages.id),
    )
    .limit(1)
    .get();
  return (
    !!first &&
    (first.delivery !== 'queued' || !waitsForParallel(db, leadId, first))
  );
}

/** Checked in the same writer transaction as the claim. An idle runtime can
 * still be accepting a prompt or waiting for the last final to be saved. */
export function hostAvailable(
  db: Pick<DrizzleDB, 'select'>,
  leadId: number,
  sessionId: number,
  wake: boolean,
) {
  const launch = db
    .select({ state: orchestratorLaunches.state })
    .from(orchestratorLaunches)
    .where(eq(orchestratorLaunches.key, 'lead:' + leadId))
    .get();
  const turn = db
    .select({ delivery: orchestratorTurns.delivery })
    .from(orchestratorTurns)
    .where(eq(orchestratorTurns.sessionId, sessionId))
    .orderBy(desc(orchestratorTurns.id))
    .limit(1)
    .get();
  if (launch && (launch.state !== 'accepted' || !turn)) return false;
  if (turn?.delivery && !turn.delivery.completed) return false;
  if (hasHumanInput(db, leadId, wake)) return false;
  return !db
    .select({ id: sessionCompletionNotices.id })
    .from(sessionCompletionNotices)
    .where(
      and(
        eq(sessionCompletionNotices.orchestratorId, leadId),
        eq(sessionCompletionNotices.recipientId, sessionId),
        inArray(sessionCompletionNotices.state, ['dispatching', 'accepted']),
      ),
    )
    .limit(1)
    .get();
}
