import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { LeadPlanEntry, SessionChatRecord } from '@elevenex/shared';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  orchestratorTurns as turns,
  leadMessages,
  orchestrators,
  sessionCompletionNotices as notices,
  orchestratorPlanEntries as entries,
  sessions,
} from '../database/schema/index.js';
import { readContinuation } from './continuation-prompt.js';

export type Cards = Pick<
  SessionChatRecord,
  'leadUpdate' | 'leadPlan' | 'leadGoal' | 'leadDecisionIds' | 'leadHandoff' | 'leadContinuation'
>;
type Action = NonNullable<
  NonNullable<SessionChatRecord['leadUpdate']>['actions']
>[number];

/** The native prompt ID is stable across compact history and live replay. Only a
 * batch the outbox claimed for this recipient can become an activity line. */
export function bindOrchestratorTurn(
  db: Pick<DrizzleDB, 'select' | 'insert' | 'update'>,
  sessionId: number,
  promptId: string,
  text: string,
) {
  const wake = /^\[Elevenex lead update ([a-f0-9-]{36})\]/.exec(text);
  let events: NonNullable<SessionChatRecord['leadUpdate']>['events'] = [];
  if (wake) {
    const rows = db
      .select({
        id: notices.id,
        kind: notices.kind,
        at: notices.createdAt,
        summary: notices.payload,
        sessionId: notices.sessionId,
        title: entries.title,
        entryKey: entries.entryKey,
        taskId: entries.taskId,
      })
      .from(notices)
      .leftJoin(entries, eq(entries.id, notices.entryId))
      .where(
        and(
          eq(notices.wakeId, wake[1]),
          eq(notices.recipientId, sessionId),
          inArray(notices.state, ['accepted', 'dispatching', 'unconfirmed']),
        ),
      )
      .orderBy(notices.id)
      .limit(16)
      .all();
    events = rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      at: row.at ?? '',
      sessionId: row.sessionId,
      // Completed reports are bounded public summaries; never attach the
      // internal report (commands and raw evidence) to a chat record.
      summary: (row.summary ?? '').slice(0, row.kind === 'completed' ? 1500 : 320),
      ...(row.entryKey ? { entryKey: row.entryKey } : {}),
      ...(row.title ? { title: row.title } : {}),
      ...(row.taskId ? { taskId: row.taskId } : {}),
    }));
  }
  const host = db.select({ id: orchestrators.id }).from(orchestrators)
    .where(eq(orchestrators.sessionId, sessionId)).get();
  // Match a receipt reserved before dispatch. Text alone never selects a thread.
  const token = /^\[Elevenex lead message ([a-f0-9-]{36})\]/.exec(text)?.[1];
  const claim = host && token ? db.select({ id: leadMessages.id }).from(leadMessages)
    .where(and(eq(leadMessages.leadId, host.id), eq(leadMessages.side, false),
      eq(leadMessages.hostSessionId, sessionId), eq(leadMessages.promptId, 'claim:' + token),
      inArray(leadMessages.delivery, ['dispatching', 'accepted', 'unconfirmed'])))
    .get() : undefined;
  // Late provider events for stopped or consumed deliveries must never
  // be reclassified as new top-level turns.
  if ((token && !claim) || (wake && !events.length)) return false;
  const inserted = db.insert(turns)
    .values({
      sessionId,
      promptId,
      delivery: host ? {
        leadId: host.id,
        ...(claim && { messageId: claim.id }),
        ...(events.length && wake ? { wakeId: wake[1] } : {}),
      } : null,
      cards: events.length
        ? { leadUpdate: { notable: false, events } }
        : continuation(db, sessionId, text),
    })
    .onConflictDoNothing()
    .run().changes > 0;
  if (inserted && claim) {
    db.update(leadMessages).set({ promptId, delivery: 'accepted', error: null })
      .where(eq(leadMessages.id, claim.id)).run();
  }
  if (!inserted && host && wake && events.length) {
    // A pre-threading installation may have persisted the native prompt
    // and its cards before shutting down with this exact batch accepted.
    const saved = db.select().from(turns).where(and(
      eq(turns.sessionId, sessionId), eq(turns.promptId, promptId), isNull(turns.delivery),
    )).get();
    if (saved?.cards.leadUpdate?.events.some(e => events.some(event => event.id === e.id)))
      db.update(turns).set({ delivery: { leadId: host.id, wakeId: wake[1] } })
        .where(and(eq(turns.id, saved.id), isNull(turns.delivery))).run();
  }
  return inserted;
}
/** A hand-over names an earlier conversation of the same lead, never another workspace's session. */
function continuation(
  db: Pick<DrizzleDB, 'select'>,
  sessionId: number,
  text: string,
): Cards {
  const card = readContinuation(text);
  if (!card || card.fromSessionId === sessionId) return {};
  const workspace = (id: number) =>
    db.select({ workspaceId: sessions.workspaceId }).from(sessions)
      .where(eq(sessions.id, id)).get()?.workspaceId;
  const own = workspace(sessionId);
  return own != null && workspace(card.fromSessionId) === own
    ? { leadContinuation: card }
    : {};
}
export function latestLeadTurn(db: Pick<DrizzleDB, 'select'>, sessionId: number) {
  return db.select().from(turns).where(eq(turns.sessionId, sessionId))
    .orderBy(desc(turns.id)).limit(1).get();
}

export function annotateTurn(
  db: DrizzleDB,
  sessionId: number,
  change: {
    action?: Action;
    notable?: boolean;
    milestone?: string;
    decisionId?: number;
    plan?: Cards['leadPlan'];
    goal?: Cards['leadGoal'];
    handoff?: Cards['leadHandoff'];
  },
) {
  const turn = latestLeadTurn(db, sessionId);
  if (!turn || turn.delivery?.completed) return false;
  const { leadUpdate, ...others } = turn.cards;
  const actions = new Set(leadUpdate?.actions);
  if (change.action) actions.add(change.action);
  const cards = {
    ...others,
    ...(change.decisionId
      ? {
          leadDecisionIds: [
            ...new Set([...(others.leadDecisionIds ?? []), change.decisionId]),
          ].slice(-10),
        }
      : {}),
    ...(change.plan ? { leadPlan: change.plan } : {}),
    ...(change.goal ? { leadGoal: change.goal } : {}),
    ...(change.handoff ? { leadHandoff: change.handoff } : {}),
    ...(leadUpdate
      ? {
          leadUpdate: {
            ...leadUpdate,
            notable:
              leadUpdate.notable ||
              change.notable === true ||
              !!change.plan ||
              !!change.goal ||
              !!change.handoff,
            actions: [...actions],
          },
        }
      : {}),
  };
  db.update(turns).set({
    cards,
    ...(change.milestone && turn.delivery
      ? { delivery: { ...turn.delivery, milestone: change.milestone.slice(0, 1200) } }
      : {}),
  }).where(eq(turns.id, turn.id)).run();
  return true;
}
export function planCard(
  plan: readonly LeadPlanEntry[],
  decisionId?: number,
): NonNullable<Cards['leadPlan']> {
  return {
    proposed: !!decisionId,
    ...(decisionId ? { decisionId } : {}),
    entries: plan.map((e) => ({
      entryKey: e.entryKey,
      title: e.title,
      brief: e.brief.slice(0, 300),
      after: e.after,
      origin: e.origin,
      ...(e.taskId ? { taskId: e.taskId } : {}),
    })),
  };
}
export function leadChatCards(
  db: DrizzleDB,
  sessionId: number,
  id: string,
): Cards {
  return (
    db
      .select({ cards: turns.cards })
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), eq(turns.promptId, id)))
      .get()?.cards ?? {}
  );
}
