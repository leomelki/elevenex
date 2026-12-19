import { eq } from 'drizzle-orm';
import { McpAgentTokenService } from '../mcp/identity/mcp-agent-token.service.js';
import { SessionCompletionOutbox } from '../sessions/session-completion-outbox.js';
import { querySessionHandles } from '../sessions/session-handle-query.js';
import { assertTaskHistoryCanBeDeleted } from '../tasks/task-deletion-guard.js';
import { createTestDb } from './testing/create-test-db.js';
import { retireWorkspaces } from './retire-workspaces.js';
import { projects, repos, sessions, workspaces, sessionCompletionNotices } from './schema/index.js';

describe('retiring unsupported workspace hosts', () => {
  let database: ReturnType<typeof createTestDb>;
  beforeEach(() => { database = createTestDb(); });
  afterEach(() => database.sqlite.close());

  it('prevents recovery, discovery and token reuse while preserving worker and snapshot history', async () => {
    const { db, sqlite } = database;
    retireWorkspaces(sqlite); // Clean installs do not have the optional columns.
    sqlite.exec(`
      ALTER TABLE workspaces ADD role TEXT NOT NULL DEFAULT 'task';
      ALTER TABLE session_completion_notices ADD orchestrator_id INTEGER;
    `);
    const project = db.insert(projects).values({ name: 'Example' }).returning().get();
    const repo = db.insert(repos).values({ name: 'Repo', projectId: project.id, path: '/repo' }).returning().get();
    const hosts = db.insert(workspaces).values(['snapshot', 'directory', 'snapshot', 'branch'].map(
      (checkoutMode, index) => ({ repoId: repo.id, name: String(index), path: '/example/' + index, checkoutMode }),
    )).returning().all();
    const [old, directory, snapshot, worker, standalone] = db.insert(sessions).values(
      [...hosts, null].map((host, index) => ({
        repoId: repo.id, workspaceId: host?.id, name: String(index), worktreePath: host?.path ?? '/repo',
        branchName: 'main', status: 'active',
      })),
    ).returning().all();
    const auth = new McpAgentTokenService(db);
    const cached = await auth.ensureToken(old.id);
    const active = await auth.ensureToken(snapshot.id);
    const unscoped = await auth.ensureToken(standalone.id);
    sqlite.prepare("UPDATE workspaces SET role='external_host' WHERE id IN (?,?)").run(hosts[0].id, hosts[1].id);
    const notices = db.insert(sessionCompletionNotices).values([
      { sessionId: worker.id, recipientId: old.id, state: 'ready' },
      { sessionId: directory.id, recipientId: worker.id, state: 'waiting' },
      { sessionId: worker.id, recipientId: snapshot.id, state: 'dispatching' },
      { sessionId: worker.id, recipientId: snapshot.id, state: 'ready' },
    ]).returning().all();
    sqlite.prepare('UPDATE session_completion_notices SET orchestrator_id=1 WHERE id=?').run(notices[2].id);
    retireWorkspaces(sqlite);
    retireWorkspaces(sqlite);
    const outbox = new SessionCompletionOutbox(db);
    expect(outbox.recoverable('waiting', 0)).toEqual([]);
    expect(outbox.recoverable('ready', 0).map(row => row.id)).toEqual([notices[3].id]);
    expect(db.select().from(sessionCompletionNotices).where(eq(sessionCompletionNotices.id, notices[2].id)).get()?.state).toBe('consumed');
    expect(db.select().from(sessions).all()).toHaveLength(5);
    expect(await auth.getToken(old.id)).toBeNull();
    // Even if an older engine writes back an obsolete bearer, both paths must reject it.
    db.update(sessions).set({ mcpAgentToken: cached }).where(eq(sessions.id, old.id)).run();
    expect(await auth.resolveSessionId(cached)).toBeNull();
    expect(await new McpAgentTokenService(db).resolveSessionId(cached)).toBeNull();
    await expect(auth.ensureToken(directory.id)).rejects.toThrow('not found');
    expect(await auth.resolveSessionId(active)).toBe(snapshot.id);
    expect(await auth.resolveSessionId(unscoped)).toBe(standalone.id);
    const page = await querySessionHandles(db, { projectId: project.id, state: 'all' });
    expect(page.total).toBe(3);
    expect(page.rows.map(row => row.id).sort()).toEqual([snapshot.id, worker.id, standalone.id].sort());
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    expect(() => assertTaskHistoryCanBeDeleted(db, { projectId: project.id })).toThrow();
    db.update(workspaces).set({ archivedAt: '2026-01-01' }).where(eq(workspaces.id, hosts[2].id)).run();
    db.update(workspaces).set({ archivedAt: '2026-01-01' }).where(eq(workspaces.id, hosts[3].id)).run();
    assertTaskHistoryCanBeDeleted(db, { projectId: project.id });
  });
});
