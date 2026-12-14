import type { LeadMessage, LeadMessageCards } from '@elevenex/shared';
import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { orchestrators } from './orchestrators.schema.js';

/** Public history belongs to the Lead and survives a change of host session. */
export const leadMessages = sqliteTable(
  'lead_messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    leadId: integer('lead_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    side: integer('side', { mode: 'boolean' }).notNull(),
    rootId: integer('root_id'),
    author: text('author').$type<LeadMessage['author']>().notNull(),
    text: text('text').notNull(),
    createdAt: text('created_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    cards: text('cards', { mode: 'json' }).$type<LeadMessageCards>(),
    // Only the initial goal has no request ID.
    requestId: text('request_id'),
    delivery: text('delivery').$type<NonNullable<LeadMessage['delivery']>>(),
    error: text('error'),
    hostSessionId: integer('host_session_id'),
    promptId: text('prompt_id'),
    // Only roots maintain these summaries, in the same transaction as the reply.
    lastReplyId: integer('last_reply_id'),
    lastReplyAt: text('last_reply_at'),
    lastReplyPreview: text('last_reply_preview'),
    replyCount: integer('reply_count').notNull().default(0),
    unreadCount: integer('unread_count').notNull().default(0),
    readThroughId: integer('read_through_id'),
  },
  (t) => [
    uniqueIndex('lead_message_lane_idx').on(t.leadId, t.side, t.id),
    index('lead_message_author_idx').on(t.leadId, t.side, t.author, t.id),
    foreignKey({
      columns: [t.leadId, t.side, t.rootId],
      foreignColumns: [t.leadId, t.side, t.id],
    }).onDelete('cascade'),
    uniqueIndex('lead_message_request_idx').on(t.leadId, t.author, t.requestId),
    uniqueIndex('lead_message_goal_idx')
      .on(t.leadId)
      .where(sql`${t.requestId} is null`),
    index('lead_message_page_idx').on(t.leadId, t.side, t.rootId, t.id),
    index('lead_message_thread_idx')
      .on(t.leadId, t.side, t.lastReplyId)
      .where(sql`${t.lastReplyId} is not null`),
    index('lead_message_unread_idx')
      .on(t.leadId, t.side)
      .where(sql`${t.unreadCount} > 0`),
    index('lead_message_delivery_idx').on(t.leadId, t.side, t.delivery, t.id),
  ],
);
