import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { workspaces } from './workspaces.schema.js';

/** Request identity survives engine restart. Terminal contents and input stay in memory. */
export const terminalReceipts = sqliteTable(
  'agent_terminal_receipts',
  {
    runId: text('run_id').primaryKey(),
    taskId: integer('task_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    sessionId: integer('session_id').notNull(),
    requestId: text('request_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    state: text('state', {
      enum: [
        'pending_approval',
        'starting',
        'running',
        'exited',
        'stopped',
        'failed_to_start',
        'outcome_unknown',
      ],
    }).notNull(),
    exitCode: integer('exit_code'),
    executionBoot: text('execution_boot'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('agent_terminal_request_idx').on(
      table.taskId,
      table.sessionId,
      table.requestId,
    ),
    index('agent_terminal_recent_idx').on(
      table.taskId,
      table.sessionId,
      table.createdAt,
    ),
    index('agent_terminal_recovery_idx').on(table.taskId, table.state),
    index('agent_terminal_age_idx').on(table.createdAt),
  ],
);
