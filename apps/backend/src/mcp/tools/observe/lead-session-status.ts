import { ForbiddenException } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import {
  orchestratorActivity as activity,
  sessionCompletionNotices as notices,
} from '../../../database/schema/index.js';
import { availableToHost } from '../../../orchestrators/parallel-identity.js';
import type { ToolContext } from '../../tool-registry/tool.types.js';

export function wantsTranscript(args: {
  transcript?: unknown;
  history?: unknown;
  cursor?: unknown;
}): boolean {
  return args.transcript === true || args.history === true || !!args.cursor;
}

/** Reuse the authority check's owner and the worker's indexed completion
 * receipt. A refresh checks current facts without opening provider history. */
export function leadSessionStatus(
  ctx: ToolContext,
  sessionId: number,
  host = ctx.services.orchestrators.board.forSession(ctx.agentSessionId),
) {
  const { board, activity: observer } = ctx.services.orchestrators;
  const nextStep =
    'End your turn while waiting for worker updates. Use read_report(eventId) for evidence or transcript:true for source text.';
  if (sessionId === host.sessionId)
    return {
      data: { sessionId, running: host.thinking, statusOnly: true },
      nextStep,
    };
  const worker = board.binding(sessionId);
  if (!worker || worker.lead.id !== host.id)
    throw new ForbiddenException('Choose an owned session.');
  const { entry, version } = worker;
  const prefix = host.id + ':turn:' + sessionId + ':';
  const row = board.db
    .select({
      pendingActionKey: activity.pendingKey,
      eventId: notices.id,
      summary: sql<string | null>`substr(${notices.payload}, 1, 240)`,
    })
    .from(activity)
    .leftJoin(
      notices,
      and(
        eq(notices.eventKey, sql`${prefix} || ${activity.lastReportAt}`),
        eq(notices.orchestratorId, host.id),
        eq(notices.entryId, entry.id),
        eq(notices.ownershipVersion, version),
        eq(notices.sessionId, sessionId),
        availableToHost(board.db),
      ),
    )
    .where(
      and(
        eq(activity.sessionId, sessionId),
        eq(activity.orchestratorId, host.id),
        eq(activity.entryId, entry.id),
        eq(activity.ownershipVersion, version),
      ),
    )
    .get();
  const key = 'lead-outcome:' + host.id + ':' + sessionId;
  const changed =
    row?.eventId &&
    ctx.cursors.get(ctx.mcpSessionId, key) !== String(row.eventId);
  if (changed) ctx.cursors.set(ctx.mcpSessionId, key, String(row.eventId));
  return {
    data: {
      statusOnly: true,
      sessionId,
      taskId: entry.taskId,
      entryKey: entry.entryKey,
      ownershipVersion: version,
      taskStage: entry.stage,
      running: observer.isWorking(sessionId),
      ...(row?.pendingActionKey && { pendingActionKey: row.pendingActionKey }),
      ...(row?.eventId && { eventId: row.eventId }),
      ...(changed && { lastOutcome: row.summary }),
    },
    nextStep,
  };
}
