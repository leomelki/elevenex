import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { LeadMessage } from '@elevenex/shared';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  leadMessages,
  leadParallelRequests as routes,
} from '../database/schema/index.js';

/** A host's own history omits independently answered messages. For main,
 * include recent public outcomes. A thread already has its earlier posts,
 * so add only replies published after the follow-up was saved. */
export function priorLinkedResults(
  db: DrizzleDB,
  message: LeadMessage,
): LeadMessage[] {
  const { rootId, leadId } = message;
  if (message.side) return [];
  const source = alias(leadMessages, 'source');
  return db
    .select({
      id: leadMessages.id,
      createdAt: leadMessages.createdAt,
      text: sql<string>`substr(${leadMessages.text},1,420)`,
      sourceMessageId: routes.messageId,
    })
    .from(routes)
    .crossJoin(leadMessages)
    .crossJoin(source)
    .where(
      and(
        eq(routes.leadId, leadId),
        eq(routes.state, 'completed'),
        lt(routes.messageId, message.id),
        eq(leadMessages.id, routes.resultId),
        eq(leadMessages.leadId, leadId),
        eq(leadMessages.side, false),
        eq(leadMessages.author, 'lead'),
        eq(routes.rootId, rootId ?? routes.messageId),
        eq(source.id, routes.messageId),
        eq(source.leadId, leadId),
        eq(source.side, false),
        eq(source.author, 'user'),
        eq(source.delivery, 'completed'),
        sql`${leadMessages.rootId} is ${source.rootId}`,
        rootId
          ? and(eq(source.rootId, rootId), gt(leadMessages.id, message.id))
          : isNull(source.rootId),
      ),
    )
    .orderBy(desc(routes.messageId))
    .limit(rootId ? 5 : 3)
    .all()
    .reverse()
    .map(({ sourceMessageId, ...reply }) => ({
      ...reply,
      leadId,
      rootId,
      side: false,
      author: 'lead',
      response: { sourceMessageId },
    }));
}
