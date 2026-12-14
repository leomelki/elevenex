import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  leadMessages,
  orchestratorLaunches as launches,
  orchestrators as leads,
  sessionCompletionNotices as notices,
} from '../database/schema/index.js';
import { bindOrchestratorTurn, latestLeadTurn } from './chat-records.js';
import { touch } from './orchestrator-events.js';

/** Read identities only. A waiting lane can contain 100 long human drafts. */
export function pendingHostWork(
  db: DrizzleDB,
  leadId: number,
  sessionId: number,
) {
  const turn = latestLeadTurn(db, sessionId);
  const unfinished =
    turn?.delivery && !turn.delivery.completed ? turn.delivery : undefined;
  const active = db
    .select({
      id: leadMessages.id,
      promptId: leadMessages.promptId,
      delivery: leadMessages.delivery,
    })
    .from(leadMessages)
    .where(
      and(
        eq(leadMessages.leadId, leadId),
        eq(leadMessages.side, false),
        eq(leadMessages.hostSessionId, sessionId),
        inArray(leadMessages.delivery, [
          'accepted',
          'dispatching',
          'unconfirmed',
        ]),
      ),
    )
    .limit(1)
    .get();
  const wake = db
    .select({ id: notices.id, wakeId: notices.wakeId, state: notices.state })
    .from(notices)
    .where(
      and(
        eq(notices.orchestratorId, leadId),
        eq(notices.recipientId, sessionId),
        inArray(notices.state, ['accepted', 'unconfirmed']),
      ),
    )
    .orderBy(asc(notices.state), desc(notices.id))
    .limit(1)
    .get();
  const launch = db
    .select({
      state: launches.state,
      prompt: launches.prompt,
      error: launches.error,
    })
    .from(launches)
    .where(
      and(
        eq(launches.key, 'lead:' + leadId),
        eq(launches.sessionId, sessionId),
        eq(launches.kind, 'lead'),
        turn
          ? eq(launches.state, 'unconfirmed')
          : inArray(launches.state, ['accepted', 'unconfirmed']),
      ),
    )
    .get();
  if (!unfinished && !active && !wake && !launch) return;
  return { leadId, sessionId, turn, unfinished, active, wake, launch };
}

export type HostWork = NonNullable<ReturnType<typeof pendingHostWork>>;

/** Only an exact native receipt proves a launch or a missed message_start.
 * Never adopt another conversation's latest answer after a restart. */
export function recoverPrompt(
  db: DrizzleDB,
  work: HostWork,
  prompt: AgentTranscriptItem,
) {
  const { leadId, sessionId, launch, turn, unfinished, active, wake } = work;
  const text = prompt.content ?? '';
  const launchMatches =
    launch &&
    text.trim() === launch.prompt.trim() &&
    (!turn || turn.promptId === prompt.id);
  const claimMatches =
    active?.promptId?.startsWith('claim:') &&
    text.startsWith('[Elevenex lead message ' + active.promptId.slice(6) + ']');
  const wakeMatches =
    wake?.wakeId &&
    text.startsWith('[Elevenex lead update ' + wake.wakeId + ']');
  if (!launchMatches && !claimMatches && !wakeMatches) return false;
  return db.transaction(
    (tx) => {
      const host = tx
        .select({
          sessionId: leads.sessionId,
          error: leads.error,
          state: leads.state,
        })
        .from(leads)
        .where(eq(leads.id, leadId))
        .get();
      if (host?.sessionId !== sessionId || host.state === 'closed')
        return false;
      if (!unfinished) bindOrchestratorTurn(tx, sessionId, prompt.id, text);
      if (!launchMatches || launch.state !== 'unconfirmed') return false;
      const restored = tx
        .update(launches)
        .set({ state: 'accepted', error: null })
        .where(
          and(
            eq(launches.key, 'lead:' + leadId),
            eq(launches.sessionId, sessionId),
            eq(launches.state, 'unconfirmed'),
          ),
        )
        .run().changes;
      if (!restored) return false;
      if (host.error === launch.error)
        tx.update(leads)
          .set({ health: 'ok', error: null })
          .where(eq(leads.id, leadId))
          .run();
      touch(tx, leadId);
      return true;
    },
    { behavior: 'immediate' },
  );
}

/** Missing history cannot prove that a batch was acted on. Preserve it for
 * inspection and free the host for new input without replaying the wake. */
export function quarantineWake(db: DrizzleDB, work: HostWork) {
  const { leadId, sessionId, wake } = work;
  if (!wake) return;
  db.update(notices)
    .set({ state: 'unconfirmed' })
    .where(
      and(
        eq(notices.orchestratorId, leadId),
        eq(notices.recipientId, sessionId),
        eq(notices.state, 'accepted'),
        wake.wakeId ? eq(notices.wakeId, wake.wakeId) : eq(notices.id, wake.id),
      ),
    )
    .run();
}
