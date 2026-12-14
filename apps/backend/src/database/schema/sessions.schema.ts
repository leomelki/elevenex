import { sql } from 'drizzle-orm';
import { integer, text, sqliteTable, index, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { repos } from './repos.schema.js';
import { workspaces } from './workspaces.schema.js';
import { sessionFolders } from './session-folders.schema.js';

export type ClaudeModelSelection = { model: string | null };
export type SessionAgentSelection = {
  provider: string;
  model?: string | null;
  reasoningEffort?: string | null;
  fastMode?: boolean;
};

export const sessions = sqliteTable(
  'sessions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    repoId: integer('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    workspaceId: integer('workspace_id').references(() => workspaces.id, {
      onDelete: 'set null',
    }),
    folderId: integer('folder_id').references(() => sessionFolders.id, {
      onDelete: 'set null',
    }),
    // Sidebar organization, independent of transcript fork provenance.
    parentSessionId: integer('parent_session_id').references((): AnySQLiteColumn => sessions.id, {
      onDelete: 'set null',
    }),
    // Delegation provenance survives independent desktop moves.
    delegatedBySessionId: integer('delegated_by_session_id').references((): AnySQLiteColumn => sessions.id, {
      onDelete: 'set null',
    }),
    // Append order within a desktop group; ID breaks ties for migrated rows.
    nestingOrder: integer('nesting_order').notNull().default(0),
    branchName: text('branch_name').notNull(),
    worktreePath: text('worktree_path').notNull(),
    transcriptWorktreePath: text('transcript_worktree_path'),
    archivedByTask: integer('archived_by_task', { mode: 'boolean' })
      .notNull()
      .default(false),
    name: text('name'),
    surface: text('surface').notNull().default('session'),
    // Temporary sessions survive refreshes/reconnects, but are deleted when
    // their UI tab is explicitly closed instead of becoming durable history.
    isTemporary: integer('is_temporary', { mode: 'boolean' })
      .notNull()
      .default(false),
    status: text('status').notNull().default('created'),
    // Tracks which sessions should be restored when their folder is unarchived.
    // Sessions already archived before the folder action remain archived.
    archivedByFolder: integer('archived_by_folder', { mode: 'boolean' })
      .notNull()
      .default(false),
    // Bearer token minted lazily when any session connects to Elevenex tools.
    // Used by the runtime's MCP connection to identify its own session and route
    // human-channel requests. Never included in model-facing session context.
    mcpAgentToken: text('mcp_agent_token'),
    // Autonomy mandate for "agent" sessions: 'full' | 'review' | 'plan'. Controls
    // the permission policy the runtime enforces (auto-allow vs. ask vs. plan-mode)
    // and which autonomy clause is substituted into the meta-agent system prompt.
    // Null for ordinary coding sessions; defaults to 'review' when read.
    agentAutonomyMode: text('agent_autonomy_mode'),
    // Composer plan mode belongs to the session, not the ephemeral runtime. Keep
    // it durable so a backend/app restart can still review a plan already present
    // in the provider transcript.
    // Null is reserved for sessions created before plan-mode persistence existed;
    // Codex resolves those once from the latest transcript item, then saves a
    // concrete value.
    planMode: integer('plan_mode', { mode: 'boolean' }),
    activeAgentProvider: text('active_agent_provider')
      .notNull()
      .default('claude'),
    claudeSessionId: text('claude_session_id').default('-1'),
    // A null column inherits Elevenex settings. { model: null } explicitly
    // delegates model selection to Claude Code.
    claudeModelSelection: text('claude_model_selection', { mode: 'json' })
      .$type<ClaudeModelSelection>(),
    // Explicit MCP selections survive cold starts. Existing sessions inherit settings.
    agentSelection: text('agent_selection', { mode: 'json' })
      .$type<SessionAgentSelection>(),
    codexSessionId: text('codex_session_id').default('-1'),
    piSessionPath: text('pi_session_path').default('-1'),
    opencodeSessionId: text('opencode_session_id').default('-1'),
    antigravitySessionId: text('antigravity_session_id'),
    antigravitySelection: text('antigravity_selection', { mode: 'json' })
      .$type<{
        model?: string | null;
        reasoningEffort?: string | null;
        mode?: string | null;
        plan?: boolean;
        /** A rewind creates a fresh native session on the next explicit send. */
        resetPending?: true;
        legacyNativeId?: string;
      }>(),
    hasInjectedWorktreeContext: integer('has_injected_worktree_context', {
      mode: 'boolean',
    })
      .notNull()
      .default(false),
    hasUnreviewedCompletion: integer('has_unreviewed_completion', {
      mode: 'boolean',
    })
      .notNull()
      .default(false),
    lastCompletionAt: text('last_completion_at'),
    lastCompletionKind: text('last_completion_kind'),
    lastStateChangeAt: text('last_state_change_at'),
    createdAt: text('created_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text('updated_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (table) => [
    index('sessions_delegated_by_idx').on(table.delegatedBySessionId),
    index('sessions_nesting_order_idx').on(table.parentSessionId, table.workspaceId, table.nestingOrder, table.id),
    index('sessions_parent_idx').on(table.parentSessionId, table.workspaceId, table.status, table.id),
    index('sessions_repo_activity_idx').on(
      table.repoId,
      table.surface,
      table.lastStateChangeAt,
      table.id,
    ),
    index('sessions_workspace_unseen_idx').on(table.workspaceId, table.id)
      .where(sql`has_unreviewed_completion = 1 and last_completion_at is not null`),
    // The Work view seeks by time across workspaces. Keep archived history
    // and temporary tabs out of all three candidate lists.
    index('sessions_work_results_idx').on(table.lastCompletionAt, table.id)
      .where(sql`surface = 'session' and is_temporary = 0 and status != 'archived' and last_completion_at is not null and has_unreviewed_completion = 1`),
    index('sessions_work_recent_idx').on(table.lastCompletionAt, table.id)
      .where(sql`surface = 'session' and is_temporary = 0 and status != 'archived' and last_completion_at is not null and has_unreviewed_completion = 0`),
    index('sessions_work_created_idx').on(table.createdAt, table.id)
      .where(sql`surface = 'session' and is_temporary = 0 and status != 'archived' and last_completion_at is null`),
    index('sessions_workspace_activity_idx').on(
      table.workspaceId,
      table.surface,
      table.lastStateChangeAt,
      table.id,
    ),
    index('sessions_folder_status_idx').on(
      table.folderId,
      table.surface,
      table.status,
      table.id,
    ),
    index('sessions_mcp_token_idx').on(table.mcpAgentToken),
  ],
);
