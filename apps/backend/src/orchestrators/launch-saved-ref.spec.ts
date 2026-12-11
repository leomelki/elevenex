import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { resolve } from 'node:path';
import * as schema from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorPlan } from './plan.service.js';
import {
  launchFailureMessage,
  OrchestratorLaunches,
  savedBaseNote,
} from './launch.service.js';
import type { TasksService } from '../tasks/tasks.service.js';
import type { TaskGitService } from '../tasks/task-git.service.js';
import type { SessionsService } from '../sessions/sessions.service.js';
import type { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';

const savedCommit = 'a'.repeat(40);
const fetchFailure = {
  code: 'fetch_failed',
  message:
    'Could not refresh refs/remotes/origin/main: git fetch made no progress for 90s. The saved revision is aaaaaaa, last fetched 19 hours ago.',
  savedCommit,
};

describe('lead launches after a failed base refresh', () => {
  let sqlite: Database.Database;
  let events: NavigationEventsService;
  let launches: OrchestratorLaunches;

  afterEach(() => {
    launches?.onModuleDestroy();
    events?.onModuleDestroy();
    sqlite?.close();
  });

  it('reports the saved base and starts from it only when start_tasks asks', async () => {
    sqlite = new Database(':memory:');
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
      .values({ projectId: project.id, name: 'mono', path: 'repo' })
      .returning()
      .get();
    const lead = db
      .insert(schema.orchestrators)
      .values({
        projectId: project.id,
        repoId: repo.id,
        title: 'Build',
        goal: 'Build it',
        requestId: 'create',
        fingerprint: 'a',
        autonomy: 'auto',
        taskPreset: { provider: 'claude' },
        leadAgent: { provider: 'codex' },
      })
      .returning()
      .get();
    const workspace = db
      .insert(schema.workspaces)
      .values({ repoId: repo.id, name: 'api', path: '', role: 'task' })
      .returning()
      .get();
    const board = new OrchestratorBoard(db);
    events = new NavigationEventsService();
    const plan = new OrchestratorPlan(
      board,
      new OrchestratorDecisions(board, events),
      events,
    );
    const failed = {
      id: workspace.id,
      taskState: 'failed',
      archivedAt: null,
      error: fetchFailure,
    };
    const tasks = {
      repo: jest.fn().mockResolvedValue({ path: 'repo', taskBaseRef: null }),
      defaults: jest.fn().mockResolvedValue({ branchName: 'api' }),
      create: jest
        .fn<
          Promise<typeof failed>,
          [number, Record<string, unknown>, unknown?, unknown?]
        >()
        .mockResolvedValue(failed),
      retry: jest.fn().mockResolvedValue({
        ...failed,
        error: {
          code: 'worktree_limit_reached',
          message: 'Stop after the retry.',
        },
      }),
    };
    const git = {
      defaultBase: jest.fn().mockResolvedValue('refs/remotes/origin/main'),
      prewarm: jest.fn(),
    };
    launches = new OrchestratorLaunches(
      board,
      tasks as unknown as TasksService,
      git as unknown as TaskGitService,
      {} as SessionsService,
      {} as AgentRuntimeRegistryService,
      events,
    );
    launches.onApplicationBootstrap();
    const entry = () =>
      db
        .select()
        .from(schema.orchestratorPlanEntries)
        .where(eq(schema.orchestratorPlanEntries.orchestratorId, lead.id))
        .get()!;
    const launch = () => db.select().from(schema.orchestratorLaunches).get()!;
    const until = async (test: () => boolean) => {
      const end = Date.now() + 5_000;
      while (!test() && Date.now() < end)
        await new Promise((r) => setTimeout(r, 10));
      expect(test()).toBe(true);
    };

    plan.set(lead.id, [
      {
        entryKey: 'api',
        title: 'Implement API',
        brief: 'Add it',
        doneWhen: 'Tests pass',
        reportSpec: 'Checks',
        after: [],
        scope: ['api'],
      },
    ]);
    plan.start(lead.id, ['api']);
    await until(
      () => entry().stage === 'failed' && launch()?.state === 'failed',
    );
    // The lead learns why, which saved commit exists, how old it is, and how to use it.
    expect(launch().error).toBe(
      `${fetchFailure.message} To start from that saved revision instead, call start_tasks for this entry with useSavedRef: true.`,
    );
    expect(tasks.create.mock.calls[0][1]).not.toHaveProperty('useSavedRef');
    expect(tasks.retry).not.toHaveBeenCalled();

    plan.start(lead.id, ['api'], { useSavedRef: true });
    expect(launch().setup).toMatchObject({ useSavedRef: true });
    await until(
      () => tasks.retry.mock.calls.length === 1 && launch().state === 'failed',
    );
    expect(tasks.retry).toHaveBeenCalledWith(workspace.id, {
      useSavedRef: true,
    });
    expect(tasks.create.mock.calls[1][1]).toMatchObject({ useSavedRef: true });
    expect(launch().error).toBe('Stop after the retry.');
  });

  it('prewarms the assignment base when a lead is created', async () => {
    sqlite = new Database(':memory:');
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
      .values({ projectId: project.id, name: 'mono', path: '/work/mono' })
      .returning()
      .get();
    const board = new OrchestratorBoard(db);
    events = new NavigationEventsService();
    const git = {
      prewarm: jest.fn(),
      defaultBase: jest.fn().mockResolvedValue('refs/remotes/upstream/trunk'),
    };
    const tasks = {
      repo: jest.fn().mockResolvedValue({
        path: '/work/mono',
        taskBaseRef: 'refs/heads/dev',
      }),
    };
    launches = new OrchestratorLaunches(
      board,
      tasks as unknown as TasksService,
      git as unknown as TaskGitService,
      {} as SessionsService,
      { getProvider: () => ({}) } as unknown as AgentRuntimeRegistryService,
      events,
    );
    // Avoid launching the lead conversation; only the creation side effect matters.
    jest
      .spyOn(launches as unknown as { start: () => Promise<void> }, 'start')
      .mockResolvedValue();
    launches.createLead({
      projectId: project.id,
      repoId: repo.id,
      goal: 'Ship it',
      autonomy: 'auto',
      taskPreset: { provider: 'claude' },
      leadAgent: { provider: 'codex' },
      requestId: 'lead',
    });
    for (let n = 0; n < 20 && !git.prewarm.mock.calls.length; n++)
      await new Promise((r) => setImmediate(r));
    expect(tasks.repo).toHaveBeenCalledWith(repo.id);
    // The same base an assignment resolves: the default branch. The repo's
    // configured task base applies only to standalone task launches.
    expect(git.prewarm).toHaveBeenCalledWith(
      '/work/mono',
      'refs/remotes/upstream/trunk',
    );
  });
});

describe('saved base messages', () => {
  it('only suggests the saved base when it exists and was not already chosen', () => {
    expect(
      launchFailureMessage(
        {
          code: 'fetch_failed',
          message: 'Could not refresh.',
          savedCommit: null,
        },
        {},
      ),
    ).toBe('Could not refresh.');
    expect(launchFailureMessage(fetchFailure, { useSavedRef: true })).toBe(
      fetchFailure.message,
    );
    expect(launchFailureMessage(null, {})).toBe(
      'Task setup failed. Inspect its workspace and retry.',
    );
  });

  it('names the saved base and its age in the assignment brief', () => {
    const fetchedAt = new Date(Date.now() - 19 * 3_600_000).toISOString();
    expect(
      savedBaseNote(
        JSON.stringify({
          savedBase: {
            ref: 'refs/remotes/origin/main',
            commit: savedCommit,
            committedAt: null,
            fetchedAt,
          },
        }),
      ),
    ).toBe(
      ' (saved origin/main aaaaaaa, last fetched 19 hours ago; the remote refresh was skipped, so it may be behind)',
    );
    expect(savedBaseNote(JSON.stringify({}))).toBe('');
    expect(savedBaseNote(null)).toBe('');
  });
});
