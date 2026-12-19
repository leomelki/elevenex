import type Database from 'better-sqlite3';

/**
 * Some older installations used non-task hosts backed by either a directory
 * or a Git snapshot. Their optional role column is the only reliable way to
 * distinguish those snapshots from ordinary tasks. Never remove checkouts,
 * leases, transcripts or the migration ledger during this compatibility pass.
 */
export function retireWorkspaces(sqlite: InstanceType<typeof Database>): void {
  const hasColumn = (table: string, name: string) =>
    !!sqlite.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, name);
  if (!hasColumn('workspaces', 'role')) return;
  const legacyNotices = hasColumn('session_completion_notices', 'orchestrator_id');

  // Run atomically before providers, MCP or notice recovery can observe the DB.
  sqlite.transaction(() => {
    sqlite.exec(`
      UPDATE workspaces
         SET checkout_mode = 'retired',
             archived_at = coalesce(archived_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
             task_finish_request = NULL
       WHERE role <> 'task' AND checkout_mode <> 'retired';

      UPDATE sessions SET status = 'archived', mcp_agent_token = NULL
       WHERE workspace_id IN (SELECT id FROM workspaces WHERE checkout_mode = 'retired')
         AND (status <> 'archived' OR mcp_agent_token IS NOT NULL);

      UPDATE session_completion_notices SET state = 'consumed', action_key = NULL
       WHERE state IN ('waiting','ready','dispatching') AND (
         ${legacyNotices ? 'orchestrator_id IS NOT NULL OR' : ''}
         EXISTS (SELECT 1 FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
                 WHERE s.id IN (recipient_id, session_id) AND w.checkout_mode = 'retired')
       );
    `);
  }).immediate();
}
