import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { resolve } from 'node:path';
import * as schema from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import type { TaskGitService } from '../tasks/task-git.service.js';
import type { TasksService } from '../tasks/tasks.service.js';
import type { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import type { SessionsService } from '../sessions/sessions.service.js';
import { OrchestratorAgentActions } from './agent-actions.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorOwnership } from './ownership.service.js';
import {
  LEAD_TASK_SESSION_LIMIT,
  OrchestratorTaskLifecycle,
} from './task-lifecycle.service.js';

function setup() {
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
  const workspace = (name: string, role: 'task' | 'lead_checkout' = 'task') =>
    db
      .insert(schema.workspaces)
      .values({ repoId: repo.id, name, path: name, role })
      .returning()
      .get();
  const session = (taskId: number, status = 'active') =>
    db
      .insert(schema.sessions)
      .values({
        repoId: repo.id,
        workspaceId: taskId,
        name: `s${taskId}`,
        branchName: 'main',
        worktreePath: 'x',
        status,
        activeAgentProvider: 'codex',
      })
      .returning()
      .get();
  const host = workspace('lead', 'lead_checkout');
  const lead = db
    .insert(schema.orchestrators)
    .values({
      projectId: project.id,
      repoId: repo.id,
      sessionId: session(host.id).id,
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
  const task = workspace('work');
  db.update(schema.workspaces)
    .set({ ownerOrchestratorId: lead.id, ownershipVersion: 1 })
    .where(eq(schema.workspaces.id, task.id))
    .run();
  const primary = session(task.id);
  const entry = db
    .insert(schema.orchestratorPlanEntries)
    .values({
      orchestratorId: lead.id,
      entryKey: 'research',
      position: 0,
      title: 'Research',
      brief: 'Look around',
      doneWhen: 'Reported',
      reportSpec: 'Findings',
      scope: [],
      after: [],
      base: 'default',
      taskId: task.id,
      agentSessionId: primary.id,
      stage: 'reported',
      lastReport: 'Found three options.',
    })
    .returning()
    .get();
  const running = { agents: 0, terminals: 0, actions: 0 };
  const status = { dirty: false };
  const record = (id: number) =>
    Promise.resolve(
      db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, id))
        .get()!,
    );
  const setTask = (values: Partial<typeof schema.workspaces.$inferInsert>) =>
    db
      .update(schema.workspaces)
      .set(values)
      .where(eq(schema.workspaces.id, task.id))
      .run();
  const tasks = {
    record,
    finishPreview: jest.fn(() => Promise.resolve({ ...running })),
    finish: jest.fn(() => {
      setTask({ archivedAt: new Date().toISOString() });
      return record(task.id);
    }),
    reopen: jest.fn(() => {
      setTask({ archivedAt: null, taskState: 'ready' });
      return record(task.id);
    }),
    waitForPreparation: jest.fn(async (id: number) => ({
      task: await record(id),
      timedOut: false,
    })),
  };
  const git = { status: jest.fn(() => Promise.resolve(status)) };
  const board = new OrchestratorBoard(db),
    events = new NavigationEventsService();
  const lifecycle = new OrchestratorTaskLifecycle(
    board,
    tasks as unknown as TasksService,
    git as unknown as TaskGitService,
    events,
  );
  const stage = () =>
    db
      .select()
      .from(schema.orchestratorPlanEntries)
      .where(eq(schema.orchestratorPlanEntries.id, entry.id))
      .get()!;
  return {
    db,
    sqlite,
    lead,
    task,
    primary,
    entry,
    running,
    status,
    tasks,
    git,
    board,
    events,
    lifecycle,
    session,
    setTask,
    stage,
  };
}

describe('lead task checkouts', () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });
  afterEach(() => {
    h.events.onModuleDestroy();
    h.sqlite.close();
  });

  it('closes only an idle, clean checkout and records the outcome', async () => {
    h.running.agents = 1;
    await expect(
      h.lifecycle.close(h.lead.id, h.entry, h.task.id, 'Done'),
    ).rejects.toThrow(/running work/i);
    h.running.agents = 0;
    h.status.dirty = true;
    await expect(
      h.lifecycle.close(h.lead.id, h.entry, h.task.id, 'Done'),
    ).rejects.toThrow(/uncommitted/i);
    expect(h.tasks.finish).not.toHaveBeenCalled();
    h.status.dirty = false;
    await expect(
      h.lifecycle.close(h.lead.id, h.entry, h.task.id, 'Findings reported'),
    ).resolves.toMatchObject({
      checkout: 'closed',
      stage: 'closed',
    });
    expect(h.stage()).toMatchObject({
      stage: 'closed',
      lastReport: 'Closed by lead: Findings reported',
    });
    expect(h.lifecycle.checkouts([h.task.id]).get(h.task.id)).toBe('closed');
    // Closing again is a no-op rather than a second finish.
    await h.lifecycle.close(h.lead.id, h.stage(), h.task.id, 'Again');
    expect(h.tasks.finish).toHaveBeenCalledTimes(1);
  });

  it('keeps a merged outcome and restores the entry when finishing fails', async () => {
    h.tasks.finish.mockRejectedValueOnce(new Error('locked'));
    await expect(
      h.lifecycle.close(h.lead.id, h.entry, h.task.id, 'Done'),
    ).rejects.toThrow('locked');
    expect(h.stage()).toMatchObject({
      stage: 'reported',
      lastReport: 'Found three options.',
    });
    await h.lifecycle.close(
      h.lead.id,
      { ...h.entry, stage: 'merged' },
      h.task.id,
      'Merged',
    );
    expect(h.stage().stage).toBe('merged');
  });

  it('reopens a closed task for follow-up but not merged work', async () => {
    await h.lifecycle.close(h.lead.id, h.entry, h.task.id, 'Paused');
    await expect(
      h.lifecycle.reopen(
        h.lead.id,
        h.stage(),
        h.task.id,
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      taskState: 'ready',
      stage: 'reported',
    });
    expect(h.stage().stage).toBe('reported');
    h.setTask({ archivedAt: new Date().toISOString() });
    await expect(
      h.lifecycle.reopen(
        h.lead.id,
        { ...h.entry, stage: 'merged' },
        h.task.id,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/new task/i);
  });

  it('bounds conversations per task and refuses closed checkouts', () => {
    for (let i = 1; i < LEAD_TASK_SESSION_LIMIT; i++) h.session(h.task.id);
    h.session(h.task.id, 'archived');
    expect(h.lifecycle.sessionCounts([h.task.id]).get(h.task.id)).toBe(
      LEAD_TASK_SESSION_LIMIT,
    );
    expect(() => h.lifecycle.assertSessionCapacity(h.task.id)).toThrow(
      /already has/i,
    );
    h.setTask({ archivedAt: new Date().toISOString() });
    expect(() => h.lifecycle.assertSessionCapacity(h.task.id)).toThrow(
      /reopen_task/i,
    );
  });

  it('targets a conversation only within the owned task', async () => {
    const other = h.db
      .insert(schema.workspaces)
      .values({
        repoId: h.task.repoId,
        name: 'other',
        path: 'other',
        role: 'task',
      })
      .returning()
      .get();
    const foreign = h.session(other.id);
    const peer = h.session(h.task.id);
    const interrupt = jest.fn(() => Promise.resolve());
    const runtime = { getProvider: () => ({ interrupt }) };
    const sessions = {
      emit: jest.fn(),
      findOne: (id: number) =>
        Promise.resolve(
          h.db
            .select()
            .from(schema.sessions)
            .where(eq(schema.sessions.id, id))
            .get()!,
        ),
    };
    const agents = new OrchestratorAgentActions(
      h.board,
      new OrchestratorOwnership(h.board, h.events),
      sessions as unknown as SessionsService,
      runtime as unknown as AgentRuntimeRegistryService,
    );
    const input = { taskId: h.task.id, expectedOwnershipVersion: 1 };
    await expect(
      agents.stop({ ...input, requestId: 'a' }, h.lead.id, foreign.id),
    ).rejects.toThrow(/this task/i);
    await agents.stop({ ...input, requestId: 'b' }, h.lead.id, peer.id);
    await agents.stop({ ...input, requestId: 'c' }, h.lead.id);
    expect(interrupt.mock.calls).toEqual([[peer.id], [h.primary.id]]);
  });
});
