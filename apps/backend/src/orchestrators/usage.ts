import { eq, sql } from 'drizzle-orm';
import type { AgentRuntimeEvent } from '../agent-runtime/agent-runtime.types.js';
import {
  orchestrators as leads,
  leadParallelRequests as routes,
} from '../database/schema/index.js';
import { record } from '../desktop-workspace/desktop-chat-projection.js';
import type { OrchestratorBoard } from './board.service.js';
import type { OrchestratorDecisions } from './decisions.service.js';
import type { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { once, touch } from './orchestrator-events.js';

export function recordReportedUsage(
  event: AgentRuntimeEvent,
  board: OrchestratorBoard,
  decisions: OrchestratorDecisions,
  navigation: NavigationEventsService,
) {
  const value = record(event.payload),
    sessionId = event.payload.sessionId;
  const leadId =
    board.binding(sessionId)?.lead.id ??
    board.db
      .select({ id: routes.leadId })
      .from(routes)
      .where(eq(routes.sessionId, sessionId))
      .get()?.id;
  if (
    !leadId ||
    typeof value.eventId !== 'string' ||
    typeof value.costUsd !== 'number' ||
    !Number.isFinite(value.costUsd) ||
    value.costUsd < 0
  )
    return;
  const micros = Math.round(value.costUsd * 1000000);
  const tokens =
    typeof value.tokens === 'number' &&
    Number.isSafeInteger(value.tokens) &&
    value.tokens >= 0
      ? value.tokens
      : 0;
  once(
    board.db,
    `usage:${sessionId}:${value.eventId}`,
    { micros, tokens },
    Boolean,
    () => {
      const updated = board.db
        .update(leads)
        .set({
          costMicros: sql`coalesce(${leads.costMicros},0)+${micros}`,
          billedTokens: sql`${leads.billedTokens}+${tokens}`,
        })
        .where(eq(leads.id, leadId))
        .returning()
        .get();
      if (
        updated.state === 'active' &&
        updated.budgetCents !== null &&
        (updated.costMicros ?? 0) >= updated.budgetCents * 10000
      ) {
        board.db
          .update(leads)
          .set({ state: 'paused' })
          .where(eq(leads.id, updated.id))
          .run();
        decisions.raise(updated.id, {
          kind: 'approval',
          question: 'The lead reached its budget. Raise the limit?',
          options: [{ label: 'Raise budget' }, { label: 'Keep paused' }],
          brief: {
            title: 'Budget reached',
            summary: `Reported spend reached $${((updated.costMicros ?? 0) / 1000000).toFixed(2)}. Raise the limit to $${Math.max(1, (updated.budgetCents * 2) / 100).toFixed(2)} to resume.`,
            evidence: [],
          },
          pendingActionKey: `budget:${updated.id}:${updated.budgetCents}`,
          escalatedBy: 'elevenex',
        });
      }
      touch(board.db, updated.id);
      return true;
    },
  );
  navigation.orchestratorChanged(leadId, true);
}
