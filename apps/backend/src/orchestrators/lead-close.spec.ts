import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq, ne } from 'drizzle-orm';
import { resolve } from 'node:path';
import * as schema from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import type { TasksService } from '../tasks/tasks.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorOwnership } from './ownership.service.js';
import { OrchestratorsService } from './orchestrators.service.js';

type Running = { agents: number; terminals: number; actions: number };

/**
 * Closing a lead must not depend on hook activity settling after an
 * interrupt, and a refused or failed close must leave the lead closable.
 */
function setup(
  options: { readonly terminals?: number; readonly failFinish?: boolean } = {},
) {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys=ON');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });
  const project = db
    .insert(schema.projects)
    .values({ name: 'Product' })
    .returning()
    .get();
  const repo = db
    .insert(schema.repos)
    .values({ projectId: project.id, name: 'UI', path: 'repo' })
    .returning()
    .get();
  const task = (name: string, role: 'task' | 'lead_checkout' = 'task') =>
    db
      .insert(schema.workspaces)
      .values({ repoId: repo.id, name, path: name, role })
      .returning()
      .get();
  const session = (w: ReturnType<typeof task>) =>
    db
      .insert(schema.sessions)
      .values({
        repoId: repo.id,
        workspaceId: w.id,
        name: w.name,
        branchName: 'main',
        worktreePath: w.path,
        status: 'active',
        activeAgentProvider: 'codex',
      })
      .returning()
      .get();
  const host = task('lead', 'lead_checkout'),
    hostSession = session(host);
  const lead = db
    .insert(schema.orchestrators)
    .values({
      projectId: project.id,
      repoId: repo.id,
      sessionId: hostSession.id,
      checkoutWorkspaceId: host.id,
      title: 'Build',
      goal: 'Build it',
      requestId: 'create',
      fingerprint: 'a',
      autonomy: 'auto',
      taskPreset: { provider: 'codex' },
      leadAgent: { provider: 'codex' },
    })
    .returning()
    .get();
  const board = new OrchestratorBoard(db),
    events = new NavigationEventsService(),
    ownership = new OrchestratorOwnership(board, events);
  const work = task('work'),
    agent = session(work);
  ownership.move(
    { taskId: work.id, expectedOwnershipVersion: 0, requestId: 'adopt' },
    lead.id,
  );
  db.update(schema.orchestratorPlanEntries)
    .set({ stage: 'working', agentSessionId: agent.id })
    .where(eq(schema.orchestratorPlanEntries.taskId, work.id))
    .run();
  // Every conversation still reports activity, as after an interrupt whose
  // idle hook has not arrived or with background work left running.
  const finishPreview = jest.fn(
    (id: number, excluded: ReadonlySet<number> = new Set()): Promise<Running> =>
      Promise.resolve({
        agents: db
          .select({ id: schema.sessions.id })
          .from(schema.sessions)
          .where(eq(schema.sessions.workspaceId, id))
          .all()
          .filter((row) => !excluded.has(row.id)).length,
        terminals: id === work.id ? (options.terminals ?? 0) : 0,
        actions: 0,
      }),
  );
  const finish = jest.fn(
    async (
      id: number,
      confirmStop: boolean,
      _afterTurn: unknown,
      finishOptions: { readonly stopSessionIds?: ReadonlySet<number> },
    ) => {
      const running = await finishPreview(id, finishOptions.stopSessionIds);
      if (!confirmStop && (running.agents || running.terminals))
        throw new Error('Stop running work before finishing this task.');
      if (options.failFinish && id === host.id)
        throw new Error('Checkout is busy.');
      db.update(schema.sessions)
        .set({ status: 'archived' })
        .where(eq(schema.sessions.workspaceId, id))
        .run();
      db.update(schema.workspaces)
        .set({ archivedAt: new Date().toISOString() })
        .where(eq(schema.workspaces.id, id))
        .run();
    },
  );
  const tasks = { finishPreview, finish } as unknown as TasksService;
  const unused = {} as never;
  const service = new OrchestratorsService(
    board,
    new OrchestratorDecisions(board, events),
    ownership,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    tasks,
    events,
  );
  const row = () =>
    db
      .select()
      .from(schema.orchestrators)
      .where(eq(schema.orchestrators.id, lead.id))
      .get()!;
  return { sqlite, db, events, service, lead, row, work, host, finish };
}

describe('closing a lead', () => {
  let h: ReturnType<typeof setup>;
  afterEach(() => {
    h.events.onModuleDestroy();
    h.sqlite.close();
  });

  it('stops its own conversations even while their activity has not settled', async () => {
    h = setup();
    const summary = await h.service.close({
      leadId: h.lead.id,
      expectedVersion: h.row().version,
      requestId: 'close',
      openTasks: 'stop',
    });
    expect(summary.state).toBe('closed');
    expect(summary.working).toBe(0);
    expect(h.finish).toHaveBeenCalledTimes(2);
    expect(
      h.db
        .select()
        .from(schema.sessions)
        .where(ne(schema.sessions.status, 'archived'))
        .all(),
    ).toEqual([]);
  });

  it('refuses before changing anything when other work is still running', async () => {
    h = setup({ terminals: 1 });
    const before = h.row();
    await expect(
      h.service.close({
        leadId: h.lead.id,
        expectedVersion: before.version,
        requestId: 'close',
        openTasks: 'stop',
      }),
    ).rejects.toThrow(/terminals/);
    expect(h.finish).not.toHaveBeenCalled();
    expect(h.row()).toMatchObject({ state: 'active', version: before.version });
  });

  it('restores the lead after a failed close so it can be closed again', async () => {
    h = setup({ failFinish: true });
    await expect(
      h.service.close({
        leadId: h.lead.id,
        expectedVersion: h.row().version,
        requestId: 'close',
        openTasks: 'stop',
      }),
    ).rejects.toThrow('Checkout is busy.');
    expect(h.row().state).toBe('active');
    expect(
      h.db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, h.work.id))
        .get()?.archivedAt,
    ).not.toBeNull();
  });
});
