import { sql } from 'drizzle-orm';
import {
  integer,
  text,
  sqliteTable,
  index,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { repos } from './repos.schema.js';
import { repoWorktrees } from './repo-worktrees.schema.js';

export const workspaces = sqliteTable(
  'workspaces',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    repoId: integer('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    path: text('path').notNull(),
    poolWorktreeId: integer('pool_worktree_id').references(
      () => repoWorktrees.id,
      { onDelete: 'set null' },
    ),
    isDefault: integer('is_default', { mode: 'boolean' })
      .notNull()
      .default(false),
    sortOrder: integer('sort_order'),
    createdFromRef: text('created_from_ref'),
    archivedAt: text('archived_at'),
    role: text('role', { enum: ['task', 'lead_checkout'] }).notNull().default('task'),
    // The orchestrator deletion trigger clears ownership and advances its version together.
    ownerOrchestratorId: integer('owner_orchestrator_id'),
    ownershipVersion: integer('ownership_version').notNull().default(0),
    taskState: text('task_state').notNull().default('ready'),
    taskBranch: text('task_branch'),
    sourceRef: text('source_ref'),
    checkoutMode: text('checkout_mode').notNull().default('branch'),
    startingCommit: text('starting_commit'),
    finalCommit: text('final_commit'),
    taskConfig: text('task_config'),
    taskError: text('task_error'),
    taskFinishRequest: text('task_finish_request', { mode: 'json' }).$type<{
      // Optional for finish requests saved before cancellation was introduced.
      requestId?: string;
      sessionId: number;
      confirmStop: boolean;
    }>(),
    taskDraft: text('task_draft').notNull().default(''),
    taskRequestId: text('task_request_id').unique(),
    // Keep the creator after Keep open so an old agent can no longer close it autonomously.
    taskCreatedBySessionId: integer('task_created_by_session_id'),
    taskTemporary: integer('task_temporary', { mode: 'boolean' }).notNull().default(false),
    linkStatus: text('link_status').notNull().default('linked'),
    desiredBranch: text('desired_branch'),
    unlinkedAt: text('unlinked_at'),
    unlinkedByProjectId: integer('unlinked_by_project_id'),
    pendingStashCommit: text('pending_stash_commit'),
    pendingStashMessage: text('pending_stash_message'),
    pendingStashCreatedAt: text('pending_stash_created_at'),
    pendingStashStatus: text('pending_stash_status'),
    createdAt: text('created_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text('updated_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (table) => [
    uniqueIndex('workspaces_repo_default_unique')
      .on(table.repoId)
      .where(sql`${table.isDefault} = 1`),
    index('workspaces_orchestrator_idx').on(table.ownerOrchestratorId),
    index('workspaces_work_idx').on(table.taskState, table.createdAt, table.id)
      .where(sql`role = 'task' and is_default = 0 and archived_at is null`),
    index('workspaces_repo_lifecycle_idx').on(table.repoId, table.archivedAt),
    index('workspaces_assignment_idx').on(
      table.poolWorktreeId,
      table.linkStatus,
    ),
  ],
);
