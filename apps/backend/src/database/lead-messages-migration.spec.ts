import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import * as schema from './schema/index.js';

it('seeds pre-existing Leads without turning old host prompts into public history or queued work', () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.pragma('foreign_keys = ON');
    const migrations = readMigrationFiles({ migrationsFolder: 'drizzle' });
    const upgrade = migrations.findIndex((migration) =>
      migration.sql.some((sql) => sql.includes('CREATE TABLE `lead_messages`')),
    );
    expect(upgrade).toBeGreaterThan(0);
    for (const migration of migrations.slice(0, upgrade))
      for (const statement of migration.sql) sqlite.exec(statement);

    sqlite.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES (1, 'App', '2026-10-01', '2026-10-01');
      INSERT INTO repos (id, project_id, name, path, created_at) VALUES (1, 1, 'App', '/app', '2026-10-01');
      INSERT INTO sessions (id, repo_id, branch_name, worktree_path, created_at, updated_at)
        VALUES (1, 1, '', '/lead', '2026-10-01', '2026-10-01');
      INSERT INTO orchestrators (id, project_id, repo_id, session_id, request_id, fingerprint,
          title, goal, autonomy, task_preset, lead_agent, created_at, updated_at)
        VALUES (1, 1, 1, 1, 'create', 'initial', 'App', 'Build the app', 'auto',
          '{"provider":"codex"}', '{"provider":"codex"}', '2026-10-01', '2026-10-02');
      INSERT INTO orchestrator_turns (session_id, prompt_id, cards)
        VALUES (1, 'native', '{"leadDecisionIds":[42]}');
    `);
    for (const statement of migrations[upgrade].sql) sqlite.exec(statement);

    const db = drizzle(sqlite, { schema });
    expect(db.select().from(schema.leadMessages).all()).toMatchObject([
      {
        leadId: 1,
        rootId: null,
        requestId: null,
        side: false,
        author: 'user',
        text: 'Build the app',
        createdAt: '2026-10-01',
        delivery: 'completed',
        cards: null,
      },
    ]);
    expect(db.select().from(schema.orchestratorTurns).all()).toMatchObject([
      {
        sessionId: 1,
        promptId: 'native',
        cards: { leadDecisionIds: [42] },
        delivery: null,
      },
    ]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    sqlite.close();
  }
});
