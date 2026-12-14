import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { leadMessages } from './lead-messages.schema.js';
import { orchestrators } from './orchestrators.schema.js';
import { sessions } from './sessions.schema.js';

/** The message is the durable identity. Each new main message has its own
 * ordering key. Follow-ups to the same root share that root's key. */
export const leadParallelRequests = sqliteTable(
  'lead_parallel_requests',
  {
    messageId: integer('message_id')
      .primaryKey()
      .references(() => leadMessages.id, { onDelete: 'cascade' }),
    leadId: integer('lead_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    rootId: integer('root_id')
      .notNull()
      .references(() => leadMessages.id, { onDelete: 'cascade' }),
    hostSessionId: integer('host_session_id').notNull(),
    sessionId: integer('session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    resultId: integer('result_id').references(() => leadMessages.id, {
      onDelete: 'set null',
    }),
    state: text('state', {
      enum: [
        'waiting',
        'starting',
        'working',
        'syncing',
        'completed',
        'failed',
        'unconfirmed',
      ],
    }).notNull(),
    phase: text('phase', { enum: ['initial', 'worker', 'outcome'] })
      .notNull()
      .default('initial'),
    reason: text('reason'),
    token: text('token'),
    promptId: text('prompt_id'),
    // Kept only on unconfirmed delivery for an explicit saved-reply check.
    nativeThreadId: text('native_thread_id'),
    entryId: integer('entry_id'),
    decisionId: integer('decision_id'),
    taskId: integer('task_id'),
    workerId: integer('worker_id'),
    ownerVersion: integer('owner_version'),
    eventId: integer('event_id'),
    updatedAt: text('updated_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex('lead_parallel_active_root_idx')
      .on(t.leadId, t.rootId)
      .where(sql`${t.state} in ('starting','working','syncing')`),
    index('lead_parallel_capacity_idx').on(t.state, t.phase, t.leadId),
    uniqueIndex('lead_parallel_session_idx').on(t.sessionId),
    uniqueIndex('lead_parallel_result_idx').on(t.resultId),
    uniqueIndex('lead_parallel_entry_idx').on(t.entryId),
    index('lead_parallel_pending_idx').on(t.leadId, t.state, t.messageId),
    index('lead_parallel_thread_idx').on(t.leadId, t.rootId, t.messageId),
  ],
);
