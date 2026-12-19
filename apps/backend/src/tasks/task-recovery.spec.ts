import { eq } from 'drizzle-orm';
import { createTestDb } from '../database/testing/create-test-db.js';
import {
  projects,
  repos,
  sessions,
  workspaces,
} from '../database/schema/index.js';
import {
  prepareTaskMissingConversation,
  taskRecoveryCandidates,
} from './task-recovery.js';

describe('persisted task recovery', () => {
  let database: ReturnType<typeof createTestDb>;
  let repoId: number;
  let sequence = 0;
  beforeEach(() => {
    database = createTestDb();
    const project = database.db
      .insert(projects)
      .values({ name: 'project' })
      .returning()
      .get();
    repoId = database.db
      .insert(repos)
      .values({ projectId: project.id, name: 'repo', path: '/repo' })
      .returning()
      .get().id;
  });
  afterEach(() => database.sqlite.close());

  function task(values: Partial<typeof workspaces.$inferInsert> = {}) {
    return database.db
      .insert(workspaces)
      .values({
        repoId,
        name: 'task',
        path: '/example',
        taskConfig: '{}',
        taskRequestId: String(++sequence),
        ...values,
      })
      .returning({ id: workspaces.id })
      .get().id;
  }
  function conversation(id: number, surface = 'session', status = 'created') {
    database.db
      .insert(sessions)
      .values({
        repoId,
        workspaceId: id,
        worktreePath: '/example',
        branchName: 'main',
        surface,
        status,
      })
      .run();
  }

  it('only yields actionable lifecycle records across recovery pages', async () => {
    const expected: number[] = [];
    for (let index = 0; index < 70; index++) {
      expected.push(task({ taskState: 'preparing' }));
      conversation(task());
    }
    task({ checkoutMode: 'directory', taskState: 'preparing' });
    const archivedConversation = task();
    conversation(archivedConversation, 'session', 'archived');
    const missionOnly = task();
    conversation(missionOnly, 'agent');
    expected.push(
      missionOnly,
      task(),
      task({ taskState: 'releasing' }),
      task({ taskState: 'finishing' }),
    );
    expected.push(task({ taskState: 'failed', taskError: 'legacy failure' }));
    const pending = task({
      taskFinishRequest: { sessionId: 1, confirmStop: false },
    });
    conversation(pending);
    expected.push(pending);
    task({ taskState: 'failed' });
    task({ taskState: 'preparing', taskConfig: null });
    task({ taskConfig: '' });
    task({ taskRequestId: null });
    task({ archivedAt: '2026-01-01' });

    const ids: number[] = [];
    for await (const row of taskRecoveryCandidates(database.db))
      ids.push(row.id);
    expect(ids).toEqual(expected);
  });

  it('rechecks conversation creation, archival and lifecycle changes before restarting preparation', () => {
    const missing = task();
    const completed = task();
    const archived = task();
    const closing = task();
    conversation(completed);
    database.db
      .update(workspaces)
      .set({ archivedAt: '2026-01-01' })
      .where(eq(workspaces.id, archived))
      .run();
    database.db
      .update(workspaces)
      .set({ taskState: 'finishing' })
      .where(eq(workspaces.id, closing))
      .run();
    expect(prepareTaskMissingConversation(database.db, missing)).toBe(true);
    for (const id of [completed, archived, closing, missing]) {
      expect(prepareTaskMissingConversation(database.db, id)).toBe(false);
    }
    expect(
      database.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, missing))
        .get()?.taskState,
    ).toBe('preparing');
  });

  it('leaves tasks created between recovery pages to the request that owns them', async () => {
    const existing = Array.from({ length: 65 }, () => task());
    const recovery = taskRecoveryCandidates(database.db);
    for (const id of existing.slice(0, 64)) {
      expect(await recovery.next()).toMatchObject({
        done: false,
        value: { id },
      });
    }
    task();
    const remaining: number[] = [];
    for await (const row of recovery) remaining.push(row.id);
    expect(remaining).toEqual(existing.slice(64));
  });
});
