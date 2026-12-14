import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq, ne } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as schema from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { TaskGitService } from '../tasks/task-git.service.js';
import type { TasksService } from '../tasks/tasks.service.js';
import { OrchestratorBoard } from './board.service.js';
import { bindOrchestratorTurn, leadChatCards } from './chat-records.js';
import { OrchestratorCheckout } from './checkout.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorOwnership } from './ownership.service.js';
import { OrchestratorsService } from './orchestrators.service.js';
import { LeadDispatchService } from './lead-dispatch.service.js';
import { LeadPublications } from './lead-publications.service.js';
import { MessageStoreService } from './message-store.service.js';
import { SideDelivery } from './side-delivery.service.js';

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
      .values({
        repoId: repo.id,
        name,
        path: name,
        role,
        checkoutMode: role === 'lead_checkout' ? 'directory' : 'branch',
      })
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
  const messages = new MessageStoreService(db);
  const publications = new LeadPublications(board, messages, events);
  const side = new SideDelivery(board, messages, unused, events);
  const dispatch = new LeadDispatchService(board, messages, publications, side, unused, unused, events);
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
    unused,
    tasks,
    events,
    dispatch,
  );
  const row = () =>
    db
      .select()
      .from(schema.orchestrators)
      .where(eq(schema.orchestrators.id, lead.id))
      .get()!;
  const checkout = new OrchestratorCheckout(db, new TaskGitService());
  const prepareTurn = () =>
    checkout.refresh(hostSession.id, new AbortController().signal);
  return {
    sqlite,
    messages,
    publications,
    side,
    db,
    events,
    service,
    lead,
    row,
    work,
    host,
    hostSession,
    finish,
    prepareTurn,
  };
}

describe('lead lifecycle', () => {
  let h: ReturnType<typeof setup>;
  afterEach(() => {
    h.service.dispatch.onModuleDestroy();
    h.side.onModuleDestroy();
    h.events.onModuleDestroy();
    h.sqlite.close();
  });

  it('records a walkthrough and accepts follow-up turns until the user closes the lead', async () => {
    h = setup();
    const { id } = h.lead;
    h.db
      .update(schema.orchestratorPlanEntries)
      .set({ stage: 'merged' })
      .where(eq(schema.orchestratorPlanEntries.taskId, h.work.id))
      .run();
    bindOrchestratorTurn(h.db, h.hostSession.id, 'first-turn', 'Build it');

    const result = h.service.finishGoal(id, 'The work is merged.');
    const completedAt = h.row().goalCompletedAt;
    expect(completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(result.state).toBe('done');
    expect(h.service.decisions.brief(result.briefId).summary).toBe(
      'The work is merged.',
    );
    expect(
      leadChatCards(h.db, h.hostSession.id, 'first-turn').leadGoal,
    ).toMatchObject({ state: 'done', tasks: 1, merged: 1 });
    const turn = h.publications.latest(h.hostSession.id)!;
    expect(h.publications.finish(turn, 'Here is the walkthrough')).toBe(true);
    expect(h.publications.finish(turn, 'Duplicate callback')).toBe(false);
    expect(h.messages.page({ leadId: id }).messages).toMatchObject([{
      text: 'Here is the walkthrough', cards: { leadGoal: { state: 'done', merged: 1 } },
    }]);
    expect(h.service.board.list({ state: 'open' }).items).toMatchObject([
      {
        id,
        state: 'active',
        sessionId: h.hostSession.id,
        goalCompletedAt: completedAt,
        caption: 'Goal complete',
      },
    ]);
    await expect(h.prepareTurn()).resolves.toBeUndefined();
    expect(h.service.board.forSession(h.hostSession.id).id).toBe(id);
    expect(h.finish).not.toHaveBeenCalled();

    h.db
      .update(schema.orchestratorPlanEntries)
      .set({ stage: 'working' })
      .where(eq(schema.orchestratorPlanEntries.taskId, h.work.id))
      .run();
    expect(h.service.board.detail(id)).toMatchObject({
      state: 'active',
      goalCompletedAt: completedAt,
      caption: 'Goal complete · 1 working',
    });

    const closed = await h.service.close({
      leadId: id,
      expectedVersion: h.row().version,
      requestId: 'close',
      openTasks: 'release',
    });
    expect(closed.state).toBe('closed');
    await expect(h.prepareTurn()).rejects.toThrow('This lead is not active.');
  });

  it('backfills the original completion from saved walkthrough receipts', () => {
    h = setup();
    const { id } = h.lead;
    h.db
      .update(schema.orchestratorPlanEntries)
      .set({ stage: 'merged' })
      .where(eq(schema.orchestratorPlanEntries.taskId, h.work.id))
      .run();
    const finish = (requestId: string, createdAt: string) => {
      const result = h.service.finishGoal(id, 'The work is merged.');
      h.db
        .insert(schema.orchestratorReceipts)
        .values({
          key: `finish:${id}:${requestId}`,
          result,
          fingerprint: requestId,
        })
        .run();
      h.db
        .update(schema.orchestratorBriefs)
        .set({ createdAt })
        .where(eq(schema.orchestratorBriefs.id, result.briefId))
        .run();
    };
    const first = '2026-12-01T10:00:00.000Z';
    finish('original', first);
    h.db
      .update(schema.orchestrators)
      .set({ goalCompletedAt: first })
      .where(eq(schema.orchestrators.id, id))
      .run();
    finish('follow-up', '2026-12-01T11:00:00.000Z');
    expect(h.row().goalCompletedAt).toBe(first);
    h.db
      .update(schema.orchestrators)
      .set({ goalCompletedAt: null })
      .where(eq(schema.orchestrators.id, id))
      .run();
    const [, backfill] = readFileSync(
      resolve(__dirname, '../../drizzle/0074_lead_goal_completion.sql'),
      'utf8',
    ).split('--> statement-breakpoint');

    h.sqlite.exec(backfill);

    expect(h.service.board.detail(id)).toMatchObject({
      state: 'active',
      goalCompletedAt: first,
    });
  });

  it('restores a previously completed lead without reopening closed leads or resuming paused ones', async () => {
    h = setup();
    const { id, projectId, repoId, autonomy, taskPreset, leadAgent } = h.lead;
    const closedAt = '2026-12-01T10:00:00.000Z';
    const otherLead = {
      projectId,
      repoId,
      autonomy,
      taskPreset,
      leadAgent,
      title: 'Other',
      goal: 'Other goal',
      fingerprint: 'b',
    };
    const [paused, closed] = h.db
      .insert(schema.orchestrators)
      .values([
        { ...otherLead, requestId: 'paused', state: 'paused' },
        { ...otherLead, requestId: 'closed', state: 'closed', closedAt },
      ])
      .returning()
      .all();
    h.db
      .update(schema.orchestrators)
      .set({ state: 'done' })
      .where(eq(schema.orchestrators.id, id))
      .run();
    const before = h.row();
    await expect(h.prepareTurn()).rejects.toThrow('This lead is not active.');

    h.sqlite.exec(
      readFileSync(
        resolve(__dirname, '../../drizzle/0073_keep_completed_leads_open.sql'),
        'utf8',
      ),
    );

    expect(h.row()).toEqual({
      ...before,
      state: 'active',
      version: before.version + 1,
    });
    await expect(h.prepareTurn()).resolves.toBeUndefined();
    expect(h.service.board.row(paused.id)).toEqual(paused);
    expect(h.service.board.row(closed.id)).toEqual(closed);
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
