import { and, count, eq, gt, inArray, min, ne, sql } from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  appSettings,
  leadParallelRequests as requests,
  orchestratorPlanEntries as entries,
  orchestrators,
} from '../database/schema/index.js';
import { slotStates } from './parallel-identity.js';

const activeStages = ['starting', 'working'] as const;

/** Check this inside the writer transaction that reserves the work. A request
 * waiting for its own worker doesn't take a second slot or block its launch. */
export function leadCapacity(
  db: Pick<DrizzleDB, 'select'>,
  lead: Pick<typeof orchestrators.$inferSelect, 'id' | 'taskLimit'>,
) {
  const workers = db
    .select({
      machine: count(),
      owned: sql<number>`count(*) filter (where ${entries.orchestratorId}=${lead.id})`,
    })
    .from(entries)
    .where(inArray(entries.stage, activeStages))
    .get()!;
  const conversations = db
    .select({
      machine: count(),
      owned: sql<number>`count(*) filter (where ${requests.leadId}=${lead.id})`,
    })
    .from(requests)
    .where(
      and(inArray(requests.state, slotStates), ne(requests.phase, 'worker')),
    )
    .get()!;
  const maximum =
    db
      .select({ n: appSettings.leadsMaxRunningAgents })
      .from(appSettings)
      .limit(1)
      .get()?.n ?? 12;
  const local = lead.taskLimit - workers.owned - conversations.owned;
  const machine = maximum - workers.machine - conversations.machine;
  return {
    available: Math.max(0, Math.min(local, machine)),
    reason: local <= 0 ? 'lead_limit' : machine <= 0 ? 'machine_limit' : null,
  };
}

// The assignment launcher drains after a short debounce. A newer conversation
// must not keep stealing the capacity an older request just gave its worker.
// Never hold up other Leads for a paused, unapproved or locally capped task.
export function oldestWorkerHandoff(db: Pick<DrizzleDB, 'select'>) {
  const runningWorkers = db
    .select({ n: count() })
    .from(entries)
    .where(
      and(
        eq(entries.orchestratorId, orchestrators.id),
        inArray(entries.stage, activeStages),
      ),
    );
  const runningRequests = db
    .select({ n: count() })
    .from(requests)
    .where(
      and(
        eq(requests.leadId, orchestrators.id),
        inArray(requests.state, slotStates),
        ne(requests.phase, 'worker'),
      ),
    );
  return db
    .select({ id: min(requests.messageId) })
    .from(entries)
    .innerJoin(requests, eq(requests.entryId, entries.id))
    .innerJoin(orchestrators, eq(orchestrators.id, entries.orchestratorId))
    .where(
      and(
        eq(entries.stage, 'queued'),
        eq(entries.approved, true),
        eq(requests.phase, 'worker'),
        eq(requests.state, 'working'),
        eq(requests.leadId, orchestrators.id),
        eq(requests.hostSessionId, orchestrators.sessionId),
        eq(orchestrators.state, 'active'),
        gt(
          orchestrators.taskLimit,
          sql<number>`(${runningWorkers}) + (${runningRequests})`,
        ),
      ),
    )
    .get()?.id;
}
