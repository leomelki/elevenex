import { count, inArray, ne, and, sql } from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  appSettings,
  leadParallelRequests as requests,
  orchestratorPlanEntries as entries,
  orchestrators,
} from '../database/schema/index.js';
import { slotStates } from './parallel-identity.js';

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
    .where(inArray(entries.stage, ['starting', 'working']))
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
