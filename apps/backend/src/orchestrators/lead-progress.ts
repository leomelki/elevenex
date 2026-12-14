import { BadRequestException, ConflictException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  leadMessages,
  leadParallelRequests as routes,
  orchestratorTurns,
} from '../database/schema/index.js';
import { acceptedRequest } from './parallel-tool-access.js';
import type { OrchestratorBoard } from './board.service.js';
import { latestLeadTurn } from './chat-records.js';

function progressLine(text: string) {
  const line = text.trim();
  if (!line || line.length > 240 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(line))
    throw new BadRequestException('Use one line of up to 240 characters.');
  return line;
}

export function setRequestProgress(
  board: OrchestratorBoard,
  closing: ReadonlySet<number>,
  sessionId: number,
  messageId: number,
  text: string,
  eventId?: number,
) {
  const line = progressLine(text);
  return board.db.transaction(
    (tx) => {
      const { route } = acceptedRequest(board, sessionId);
      // The same session can resume for a report. A delayed initial update
      // cannot replace the worker's status or the resumed turn's checkpoint.
      if (
        closing.has(route.leadId) ||
        route.messageId !== messageId ||
        (route.phase === 'initial'
          ? route.entryId !== null || eventId !== undefined
          : route.phase !== 'outcome' || route.eventId !== eventId)
      )
        throw new ConflictException('This request cannot report progress.');
      if (line === route.reason) return;
      tx.update(routes)
        .set({ reason: line, updatedAt: new Date().toISOString() })
        .where(eq(routes.messageId, messageId))
        .run();
      return route.leadId;
    },
    { behavior: 'immediate' },
  );
}

/** Return the lead to refresh only when its public checkpoint actually changed. */
export function setLeadProgress(
  board: OrchestratorBoard,
  sessionId: number,
  messageId: number,
  text: string,
): number | undefined {
  const line = progressLine(text);

  return board.db.transaction(
    (tx) => {
      // The MCP caller identifies a session, not a turn. A late call must
      // still match the exact accepted human prompt in the current host.
      const lead = board.forSession(sessionId);
      const turn = latestLeadTurn(tx, sessionId);
      const delivery = turn?.delivery;
      if (
        lead.turnInterrupted ||
        !turn ||
        !delivery ||
        delivery.leadId !== lead.id ||
        delivery.messageId !== messageId ||
        delivery.completed ||
        delivery.syncingAt ||
        delivery.wakeId ||
        delivery.postId ||
        turn.cards.leadUpdate ||
        turn.promptId.startsWith('claim:')
      )
        throw new ConflictException('This lead turn cannot report progress.');
      const source = tx
        .select({ id: leadMessages.id })
        .from(leadMessages)
        .where(
          and(
            eq(leadMessages.id, messageId),
            eq(leadMessages.leadId, lead.id),
            eq(leadMessages.hostSessionId, sessionId),
            eq(leadMessages.promptId, turn.promptId),
            eq(leadMessages.side, false),
            eq(leadMessages.author, 'user'),
            eq(leadMessages.delivery, 'accepted'),
          ),
        )
        .get();
      if (!source)
        throw new ConflictException(
          'Progress requires the current accepted public user message.',
        );
      if (delivery.publicProgress?.text === line) return;
      tx.update(orchestratorTurns)
        .set({
          delivery: {
            ...delivery,
            publicProgress: { text: line, updatedAt: new Date().toISOString() },
          },
        })
        .where(eq(orchestratorTurns.id, turn.id))
        .run();
      return lead.id;
    },
    { behavior: 'immediate' },
  );
}
