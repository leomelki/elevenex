import { OrchestratorGitObserver } from '../orchestrators/git-observer.service.js';
import { GhCommandRunnerService } from '../github/gh-command-runner.service.js';
import { RepoContextResolverService } from '../github/repo-context-resolver.service.js';
import { OrchestratorHealth } from '../orchestrators/health.service.js';
import { OrchestratorBoard } from '../orchestrators/board.service.js';
import { OrchestratorPlan } from '../orchestrators/plan.service.js';
import { OrchestratorLaunches } from '../orchestrators/launch.service.js';
import { OrchestratorCheckout } from '../orchestrators/checkout.service.js';
import { OrchestratorDecisions } from '../orchestrators/decisions.service.js';
import { OrchestratorActivity } from '../orchestrators/activity.service.js';
import { OrchestratorOwnership } from '../orchestrators/ownership.service.js';
import { OrchestratorAgentActions } from '../orchestrators/agent-actions.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import type { AgentPromptOptions } from '../agent-runtime/agent-runtime.types.js';
import type { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import Database from 'better-sqlite3';
import { ConflictException, ValidationPipe } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import * as schema from '../database/schema/index.js';
import { DrizzleDB } from '../database/database.provider.js';
import { worktreeSimpleGit } from '../config/system-paths.js';
import * as systemPaths from '../config/system-paths.js';
import { WorktreesService } from '../worktrees/worktrees.service.js';
import { WorktreePoolService } from '../worktrees/worktree-pool.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { WorktreeContextService } from '../worktree-context/worktree-context.service.js';
import { TextAgentGenerationService } from '../agent-generation/text-agent-generation.service.js';
import { BranchesService } from '../branches/branches.service.js';
import { ClaudeHooksService } from '../claude-hooks/claude-hooks.service.js';
import { UserPtyManager } from '../user-terminal/user-pty-manager.service.js';
import type { TaskAppHost } from '../task-apps/task-app-host.js';
import { ActionsService } from '../actions/actions.service.js';
import { TasksService, conciseFailureMessage } from './tasks.service.js';
import { TasksController } from './tasks.controller.js';
import { TaskGitService, taskBranchSlug } from './task-git.service.js';
import { BoundedLogFile } from '../backend-logs/bounded-log-file';
import { TaskWorktreeAllocator } from './task-worktree-allocator.service.js';
import { TaskSetup } from './task.types.js';
import { assertWorkspaceCanExecute } from '../workspaces/workspace-ownership.js';
import { compareWorkspaceOrder } from '../workspaces/workspace-order.js';

// Terminals are injected stubs in this suite; loading a native PTY is unnecessary.
jest.mock('node-pty', () => ({ spawn: jest.fn() }));

jest.setTimeout(60000);

describe('conciseFailureMessage', () => {
  it('drops git progress output and keeps the actual failure', () => {
    const progress = Array.from(
      { length: 500 },
      (_, index) => `Updating files:  ${index % 100}% (${index}/450446)`,
    ).join('\r');
    expect(
      conciseFailureMessage(
        `Preparing worktree (detached HEAD 2c550b233f9a)\n${progress}\nerror: unable to write file a.txt: No space left on device\nfatal: cannot create directory`,
      ),
    ).toBe(
      'Preparing worktree (detached HEAD 2c550b233f9a)\nerror: unable to write file a.txt: No space left on device\nfatal: cannot create directory',
    );
  });

  it('keeps the tail of very long messages', () => {
    const message = conciseFailureMessage(`${'x'.repeat(5000)}\nfatal: end`);
    expect(message.length).toBeLessThanOrEqual(2001);
    expect(message.endsWith('fatal: end')).toBe(true);
  });
});

describe('Task lifecycle with real Git and migrations', () => {
  let root: string;
  let repoPath: string;
  let db: DrizzleDB;
  let sqlite: InstanceType<typeof Database>;
  let service: TasksService;
  let gitService: TaskGitService;
  let navigation: NavigationEventsService;
  let worktreeContext: WorktreeContextService;
  let repo: typeof schema.repos.$inferSelect;
  const hooks = Object.assign(new EventEmitter(), {
    getStatus: jest.fn(() => 'idle'),
    getActivity: jest.fn(
      (): { activityStatus: string; backgroundActive: boolean } => ({
        activityStatus: hooks.getStatus(),
        backgroundActive: false,
      }),
    ),
  });
  const terminals = {
    isAlive: jest.fn(() => false),
    hasTmuxSessionForTerminal: jest.fn(async () => false),
    destroy: jest.fn(async () => true),
  };
  const actions = {
    listByWorktree: jest.fn(async () => []),
    getRunningCount: jest.fn(async () => ({ count: 0 })),
    stop: jest.fn(),
  };
  const apps = { count: jest.fn(() => 0), stopAll: jest.fn(async (_id: number) => undefined) };
  let stopSession: jest.Mock;
  let releaseSession: jest.Mock;
  let reactivateRuntime: jest.Mock;
  let allocator: TaskWorktreeAllocator;
  let assertProjectIsActive: jest.Mock;

  beforeEach(async () => {
    apps.count.mockReturnValue(0);
    apps.stopAll.mockReset().mockResolvedValue(undefined);
    root = await realpath(await mkdtemp(join(tmpdir(), 'elevenex-tasks-')));
    repoPath = join(root, 'repo');
    await mkdir(repoPath);
    const git = worktreeSimpleGit(repoPath);
    await git.raw(['init']);
    await git.raw(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    await git.addConfig('user.name', 'Task tests');
    await git.addConfig('user.email', 'tasks@example.test');
    await git.raw(['commit', '--allow-empty', '-m', 'Initial']);
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });
    const [project] = await db
      .insert(schema.projects)
      .values({ name: 'Test' })
      .returning();
    [repo] = await db
      .insert(schema.repos)
      .values({ projectId: project.id, name: 'repo', path: repoPath })
      .returning();
    hooks.getStatus.mockReturnValue('idle');
    hooks.getActivity.mockImplementation(() => ({
      activityStatus: hooks.getStatus(),
      backgroundActive: false,
    }));
    terminals.isAlive.mockReturnValue(false);
    terminals.hasTmuxSessionForTerminal.mockResolvedValue(false);
    gitService = new TaskGitService();
    // Keep refresh failure logs out of the developer's data directory.
    Object.defineProperty(gitService, 'refreshLog', {
      value: new BoundedLogFile(() => join(root, 'logs', 'git-refresh.log')),
    });
    navigation = new NavigationEventsService();
    const sessions = {
      create: jest.fn(async ({ workspaceId }: { workspaceId: number }) => {
        const task = (
          await db
            .select()
            .from(schema.workspaces)
            .where(eq(schema.workspaces.id, workspaceId))
        )[0];
        // Like SessionsService.create, a lead directory's conversation uses the lead's harness.
        const leadAgent = task.role === 'lead_checkout'
          ? db
            .select({ agent: schema.orchestrators.leadAgent })
            .from(schema.orchestrators)
            .where(eq(schema.orchestrators.checkoutWorkspaceId, workspaceId))
            .get()?.agent ?? { provider: 'codex' as const }
          : undefined;
        return (
          await db
            .insert(schema.sessions)
            .values({
              repoId: repo.id,
              workspaceId,
              worktreePath: task.path,
              transcriptWorktreePath: task.path,
              branchName: task.taskBranch ?? '',
              name: 'Conversation',
              ...(leadAgent
                ? { activeAgentProvider: leadAgent.provider, agentSelection: leadAgent }
                : {}),
            })
            .returning()
        )[0];
      }),
      archiveAndStop: jest.fn(async (id: number) => {
        await db
          .update(schema.sessions)
          .set({ status: 'archived' })
          .where(eq(schema.sessions.id, id));
      }),
      stopForWorktreeRelease: jest.fn(async (id: number) => {
        const session = (
          await db
            .select()
            .from(schema.sessions)
            .where(eq(schema.sessions.id, id))
        )[0];
        if (session.status !== 'archived')
          await db
            .update(schema.sessions)
            .set({ status: 'stopped' })
            .where(eq(schema.sessions.id, id));
      }),
      reactivateRuntime: jest.fn(async (id: number) => {
        const session = (
          await db
            .select()
            .from(schema.sessions)
            .where(eq(schema.sessions.id, id))
        )[0];
        const task = (
          await db
            .select()
            .from(schema.workspaces)
            .where(eq(schema.workspaces.id, session.workspaceId!))
        )[0];
        expect(['preparing', 'releasing']).toContain(task.taskState);
      }),
    };
    stopSession = sessions.archiveAndStop;
    releaseSession = sessions.stopForWorktreeRelease;
    reactivateRuntime = sessions.reactivateRuntime;
    allocator = new TaskWorktreeAllocator(
      db,
      gitService,
      new WorktreesService(),
      hooks as unknown as ClaudeHooksService,
      terminals as unknown as UserPtyManager,
      actions as unknown as ActionsService,
    );
    worktreeContext = new WorktreeContextService(
      db,
      sessions as unknown as SessionsService,
      { generate: jest.fn() } as unknown as TextAgentGenerationService,
    );
    assertProjectIsActive = jest.fn();
    service = new TasksService(
      db,
      gitService,
      allocator,
      { assertProjectIsActive } as unknown as ProjectsService,
      sessions as unknown as SessionsService,
      {
        invalidateCache: jest.fn(),
        getBranches: jest.fn().mockResolvedValue([]),
      } as unknown as BranchesService,
      hooks as unknown as ClaudeHooksService,
      terminals as unknown as UserPtyManager,
      actions as unknown as ActionsService,
      worktreeContext,
      apps as unknown as TaskAppHost,
      navigation,
    );
    service.onModuleInit();
  });
  afterEach(async () => {
    service?.onModuleDestroy();
    navigation?.onModuleDestroy();
    if (service)
      await Promise.allSettled([
        ...(service as any).operations.values(),
        ...(service as any).deferredFinishes.values(),
      ]);
    sqlite?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function settled(id: number) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const task = await service.get(id);
      if (
        task.taskState !== 'preparing' &&
        (task.taskState !== 'ready' || task.sessions.length > 0)
      )
        return task;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Task preparation did not settle');
  }
  async function create(branchName: string, patch: Partial<TaskSetup> = {}, creatorId?: number) {
    const task = await service.create(repo.id, {
      requestId: randomUUID(),
      mode: 'new',
      branchName,
      baseRef: 'main',
      ...patch,
    }, creatorId);
    return settled(task.id);
  }

  it('runs leads without Git allocation and receives completions from isolated task checkouts', async () => {
    const nav = navigation;
    const board = new OrchestratorBoard(db),
      decisions = new OrchestratorDecisions(board, nav),
      plan = new OrchestratorPlan(board, decisions, nav);
    const chats = Object.assign(new EventEmitter(), {
      start: async (id: number) =>
        db
          .update(schema.sessions)
          .set({ status: 'active' })
          .where(eq(schema.sessions.id, id))
          .run(),
      findOne: async (id: number) =>
        db
          .select()
          .from(schema.sessions)
          .where(eq(schema.sessions.id, id))
          .get()!,
      updateActiveAgentProvider: async (id: number, provider: string) =>
        db
          .update(schema.sessions)
          .set({ activeAgentProvider: provider })
          .where(eq(schema.sessions.id, id))
          .run(),
    });
    const sessions = chats as unknown as SessionsService;
    const sends: number[] = [];
    const provider = Object.assign(new EventEmitter(), {
      getModelCatalog: jest.fn(async () => undefined),
      getRuntimeState: async () => ({ runPhase: 'idle', sessionState: 'idle' }),
      setSelectedModel: jest.fn(async (_id: number, _model: string) => undefined),
      getHistory: async (id: number) => [
        { id: 'prompt', kind: 'user', content: 'Assignment' },
        { id: 'reply', kind: 'assistant', content: 'Finished task ' + id },
      ],
      submitPrompt: async (
        id: number,
        _text: string,
        _title: undefined,
        _media: undefined,
        options: AgentPromptOptions,
      ) => {
        options.beforeDispatch?.();
        sends.push(id);
        options.onAccepted?.('running');
      },
    });
    const registry = {
      getProvider: () => provider,
      listProviders: () => [{ id: 'codex' }],
    } as unknown as AgentRuntimeRegistryService;
    const launches = new OrchestratorLaunches(
      board,
      service,
      gitService,
      sessions,
      registry,
      nav,
    );
    const actions = new OrchestratorAgentActions(
      board,
      new OrchestratorOwnership(board, nav),
      sessions,
      registry,
    );
    const health = new OrchestratorHealth(board, decisions, actions, nav);
    const monitor = new OrchestratorActivity(
      board,
      registry,
      sessions,
      actions,
      decisions,
      nav,
      gitService,
      health,
    );
    const until = async (test: () => boolean) => {
      const end = Date.now() + 45000;
      while (!test() && Date.now() < end)
        await new Promise((r) => setTimeout(r, 25));
      expect(test()).toBe(true);
    };
    launches.onApplicationBootstrap();
    monitor.onApplicationBootstrap();
    const dataRoot = join(root, 'engine-data');
    const env = jest.replaceProperty(process, 'env', { ...process.env, ELEVENEX_DATA_ROOT: dataRoot });
    const refresh = jest.spyOn(gitService, 'refresh');
    const defaultBase = jest.spyOn(gitService, 'defaultBase');
    // Lead creation only starts a background base refresh for assignments.
    const prewarm = jest
      .spyOn(gitService, 'prewarm')
      .mockResolvedValue(undefined);
    const initialHead = await gitService.resolve(repoPath, 'HEAD');
    try {
      const input = {
        projectId: repo.projectId,
        repoId: repo.id,
        goal: 'Split the release work',
        autonomy: 'auto',
        taskPreset: { provider: 'codex' },
        leadAgent: { provider: 'codex' },
        requestId: 'release',
      } as const;
      const lead = launches.createLead(input);
      expect(board.detail(lead.id).startup).toBe('starting_agent');
      expect(provider.getModelCatalog).toHaveBeenCalledTimes(1);
      const progress = new Set<string>();
      nav.on('tree-invalidated', () => {
        const stage = board.detail(lead.id).startup;
        if (stage) progress.add(stage);
      });
      expect(launches.createLead(input).id).toBe(lead.id);
      await until(
        () => sends.length === 1 || board.row(lead.id).health === 'failed',
      );
      expect(board.row(lead.id).error).toBeNull();
      expect([...progress]).toEqual(expect.arrayContaining([
        'starting_agent', 'sending_goal',
      ]));
      expect(board.detail(lead.id).startup).toBeUndefined();
      const host = await service.record(board.row(lead.id).checkoutWorkspaceId!);
      expect(host).toMatchObject({
        role: 'lead_checkout', path: join(dataRoot, 'leads', String(lead.id)),
        poolWorktreeId: null, startingCommit: null, taskBranch: null,
      });
      expect(await fs.readdir(host.path)).toEqual([]);
      const sessionId = board.row(lead.id).sessionId!;
      expect(await sessions.findOne(sessionId)).toMatchObject({ worktreePath: host.path });
      await new OrchestratorCheckout(db, gitService).refresh(sessionId, new AbortController().signal);
      expect(refresh).not.toHaveBeenCalled();
      // Each createLead starts a background prewarm after resolving the
      // assignments' base; wait for those to settle before counting.
      await until(
        () =>
          prewarm.mock.calls.length > 0 &&
          prewarm.mock.calls.length === defaultBase.mock.calls.length,
      );
      // Only resolving the assignments' base for the prewarm reads defaults.
      expect(defaultBase).toHaveBeenCalledTimes(prewarm.mock.calls.length);
      expect(prewarm).toHaveBeenCalledWith(
        repoPath,
        await gitService.defaultBase(repoPath),
      );
      expect(db.select().from(schema.repoWorktrees).all()).toHaveLength(0);
      expect(db.select().from(schema.taskReservations).all()).toHaveLength(0);
      expect(await service.list(repo.id)).toHaveLength(0);
      await expect(service.finish(host.id)).rejects.toThrow('Close the lead');
      const keys = ['api', 'docs', 'ui'];
      plan.set(
        lead.id,
        keys.map((entryKey) => ({
          entryKey,
          title: entryKey,
          brief: 'Work on ' + entryKey,
          doneWhen: 'Validated',
          reportSpec: 'Checks',
          scope: [entryKey],
          after: [],
          ...(entryKey === 'docs' ? { agent: { provider: 'claude' as const, model: 'opus' } } : {}),
        })),
      );
      plan.start(lead.id, keys);
      await until(
        () =>
          sends.length === 4 ||
          board.entries(lead.id).some((e) => e.stage === 'failed'),
      );
      const started = board.entries(lead.id);
      const docs = started.find(entry => entry.entryKey === 'docs')!;
      const apiAgent = started.find(entry => entry.entryKey === 'api')!;
      expect(docs.agent).toEqual({ provider: 'claude', model: 'opus' });
      expect(provider.setSelectedModel).toHaveBeenCalledWith(docs.agentSessionId, 'opus');
      expect((await sessions.findOne(docs.agentSessionId!)).activeAgentProvider).toBe('claude');
      expect((await sessions.findOne(apiAgent.agentSessionId!)).activeAgentProvider).toBe('codex');
      expect(started.map((e) => e.stage)).toEqual([
        'working',
        'working',
        'working',
      ]);
      const tasks = await service.list(repo.id);
      expect(tasks).toHaveLength(3);
      expect(
        new Set([...tasks.map((t) => t.path), host.path, repoPath]).size,
      ).toBe(5);
      for (const entry of started) {
        const id = entry.agentSessionId!;
        db.update(schema.sessions)
          .set({ lastCompletionAt: new Date().toISOString() })
          .where(eq(schema.sessions.id, id))
          .run();
        chats.emit('session-completion-changed', { sessionId: id });
      }
      await until(() =>
        board.entries(lead.id).every((e) => e.stage === 'reported'),
      );
      const reports = db
        .select()
        .from(schema.sessionCompletionNotices)
        .all()
        .filter((n) => n.kind === 'completed');
      expect(reports.map((n) => n.recipientId)).toEqual(
        Array(3).fill(board.row(lead.id).sessionId),
      );
      expect(reports.every((n) => n.payload?.includes('Finished task'))).toBe(
        true,
      );
      expect(sends).toHaveLength(4);

      const api = tasks.find(t => t.id === started[0].taskId)!;
      const checkout = worktreeSimpleGit(api.path);
      await writeFile(join(api.path, 'api.txt'), 'Release API');
      await checkout.add(['api.txt']);
      await checkout.raw(['commit', '-m', 'API ready']);
      const apiHead = await gitService.resolve(api.path,'HEAD');
      const dependents = [
        {entryKey:'stack',base:'stacked' as const},
        {entryKey:'integration',base:'after_merge' as const}
      ].map(e=>({...e,title:e.entryKey,brief:'Use the API',doneWhen:'Validated',reportSpec:'Checks',scope:[e.entryKey],after:['api']}));
      plan.set(lead.id,dependents);
      plan.start(lead.id,dependents.map(e=>e.entryKey));
      await until(()=>board.entries(lead.id).some(e=>e.entryKey==='stack'&&e.stage==='working'));
      expect(board.entries(lead.id).find(e=>e.entryKey==='stack')?.baseCommit).toBe(apiHead);
      expect(board.entries(lead.id).find(e=>e.entryKey==='integration')?.queueReason).toBe('waiting_for:api');
      await worktreeSimpleGit(repoPath).raw(['merge','--ff-only',api.taskBranch!]);
      const observer=new OrchestratorGitObserver(board,gitService,new GhCommandRunnerService(),new RepoContextResolverService(),nav);
      try{
        observer.onApplicationBootstrap();
        await until(()=>board.entries(lead.id).some(e=>e.entryKey==='integration'&&e.stage==='working'));
        expect(board.entries(lead.id).find(e=>e.entryKey==='integration')?.baseCommit).toBe(apiHead);
        expect(board.entries(lead.id).find(e=>e.entryKey==='api')?.stage).toBe('merged');
      }finally{observer.onModuleDestroy();}

      const branch = 'refs/heads/continue-release';
      await worktreeSimpleGit(repoPath).raw(['branch', 'continue-release', initialHead]);
      const existing = await launches.createTask({
        projectId: repo.projectId, repoId: repo.id, prompt: 'Continue the release',
        mode: 'existing', branch, preset: { provider: 'codex' }, requestId: 'continue-release',
      });
      expect(await service.record(existing.taskId)).toMatchObject({
        taskBranch: 'continue-release', sourceRef: branch, startingCommit: initialHead,
      });
      const retryRoot = join(root, 'recoverable-engine-directory');
      await writeFile(retryRoot, 'directory unavailable');
      process.env.ELEVENEX_DATA_ROOT = retryRoot;
      const second = launches.createLead({ ...input, requestId: 'second' });
      await until(() => board.row(second.id).health === 'failed');
      const workspaceId = board.row(second.id).checkoutWorkspaceId!;
      expect(board.row(second.id).sessionId).toBeNull();
      await rm(retryRoot);
      launches.retryLead(second.id);
      await until(() => board.row(second.id).sessionId !== null);
      const secondHost = await service.record(workspaceId);
      expect(board.row(second.id).checkoutWorkspaceId).toBe(workspaceId);
      expect(secondHost.path).toBe(join(retryRoot, 'leads', String(second.id)));
      const finished = await service.finish(host.id, false, undefined, { leadCheckout: true });
      expect(finished.sessions[0]).toMatchObject({ id: sessionId, status: 'archived' });
      expect(finished).toMatchObject({ linkStatus: 'unlinked', taskError: null, finalCommit: null });
      expect((await service.get(secondHost.id)).linkStatus).toBe('linked');
    } finally {
      defaultBase.mockRestore();
      refresh.mockRestore();
      env.restore();
      health.onModuleDestroy();
      monitor.onModuleDestroy();
      launches.onModuleDestroy();
      nav.onModuleDestroy();
    }
  });

  it('retains the checkout when an app is still starting or its stop fails', async () => {
    const task = await create('release-app');
    apps.count.mockReturnValue(1);
    expect(await service.releasePreview(task.id)).toMatchObject({ apps: 1 });
    await expect(service.releaseWorktree(task.id)).rejects.toMatchObject({ response: { code: 'running_work' } });
    expect(apps.stopAll).not.toHaveBeenCalled();
    apps.stopAll.mockRejectedValueOnce(new Error('App still stopping'));
    await expect(service.releaseWorktree(task.id, true)).rejects.toThrow();
    expect((await service.record(task.id)).linkStatus).toBe('linked');
    expect(apps.stopAll).toHaveBeenCalledWith(task.id);
  });

  it('lets the creating session finish a clean temporary task and preserves conversation history', async () => {
    const owner = (await create('temporary-task-owner')).sessions[0]!;
    const task = await create('temporary-review', {}, owner.id);
    expect(task).toMatchObject({ taskCreatedBySessionId: owner.id, taskTemporary: true });

    await expect(service.finish(task.id, false, undefined, {
      agent: { sessionId: task.sessions[0]!.id, userRequested: false },
    })).rejects.toMatchObject({ response: { code: 'task_finish_requires_user' } });

    const finished = await service.finish(task.id, false, undefined, {
      agent: { sessionId: owner.id, userRequested: false },
    });
    expect(finished).toMatchObject({ taskTemporary: false, linkStatus: 'unlinked' });
    expect(finished.archivedAt).toBeTruthy();
    expect(finished.sessions[0]).toMatchObject({ id: task.sessions[0]!.id, status: 'archived' });
    expect((await service.get(owner.workspaceId!)).archivedAt).toBeNull();
  });

  it('keeps temporary work open when dirty, running or kept open during the finish check', async () => {
    const owner = (await create('temporary-task-owner')).sessions[0]!;
    const task = await create('temporary-review', {}, owner.id);
    const options = { agent: { sessionId: owner.id, userRequested: false } };
    const localFile = join(task.path, 'uncommitted.txt');
    await writeFile(localFile, 'preserve these edits');
    await expect(service.finish(task.id, false, undefined, options))
      .rejects.toMatchObject({ response: { code: 'temporary_checkout_dirty' } });
    expect(await readFile(localFile, 'utf8')).toBe('preserve these edits');
    await rm(localFile);

    hooks.getActivity.mockReturnValueOnce({ activityStatus: 'running', backgroundActive: false });
    await expect(service.finish(task.id, true, undefined, options))
      .rejects.toMatchObject({ response: { code: 'running_work' } });

    apps.count.mockReturnValueOnce(1);
    await expect(service.finish(task.id, true, undefined, options))
      .rejects.toMatchObject({ response: { code: 'running_work', apps: 1 } });
    expect(apps.stopAll).not.toHaveBeenCalled();

    const finishPreview = service.finishPreview.bind(service);
    const preview = jest.spyOn(service, 'finishPreview').mockImplementationOnce(async id => {
      await service.keepOpen(id);
      return finishPreview(id);
    });
    try {
      await expect(service.finish(task.id, false, undefined, options))
        .rejects.toThrow('This task changed while checking whether it could close.');
    } finally {
      preview.mockRestore();
    }
    await expect(service.finish(task.id, false, undefined, options))
      .rejects.toMatchObject({ response: { code: 'task_finish_requires_user' } });
    expect(await service.record(task.id)).toMatchObject({ archivedAt: null, taskTemporary: false });
    expect(stopSession).not.toHaveBeenCalled();
  });

  it('skips a missing path reserved by a failed task without stealing its assignment', async () => {
    const reservedPath = join(root, '.worktrees', 'repo', 'repo-1');
    const [missing] = await db
      .insert(schema.workspaces)
      .values({
        repoId: repo.id,
        name: 'Missing checkout',
        path: reservedPath,
        linkStatus: 'unlinked',
        taskState: 'failed',
      })
      .returning();
    await db.insert(schema.taskReservations).values({
      taskId: missing.id,
      repositoryKey: await gitService.repositoryKey(repoPath),
      branchName: null,
      path: reservedPath,
    });
    const task = await create('after-missing');
    expect(task).toMatchObject({
      taskState: 'ready',
      path: join(root, '.worktrees', 'repo', 'repo-2'),
    });
    expect(
      await db
        .select()
        .from(schema.taskReservations)
        .where(eq(schema.taskReservations.taskId, missing.id)),
    ).toEqual([expect.objectContaining({ path: reservedPath })]);
  });

  it('reports the owning task for a reserved branch even when its directory is absent', async () => {
    const [owner] = await db
      .insert(schema.workspaces)
      .values({
        repoId: repo.id,
        name: 'Interrupted',
        path: '',
        taskState: 'failed',
        linkStatus: 'unlinked',
      })
      .returning();
    await db.insert(schema.taskReservations).values({
      taskId: owner.id,
      repositoryKey: await gitService.repositoryKey(repoPath),
      branchName: 'reserved-branch',
      path: join(root, 'absent'),
    });
    const task = await create('reserved-branch');
    expect(task).toMatchObject({
      taskState: 'failed',
      error: { code: 'branch_in_use', existingTaskId: owner.id },
    });
    expect(await new WorktreesService().listWorktrees(repoPath)).toHaveLength(
      1,
    );
    await service.retry(task.id, { checkoutMode: 'snapshot' });
    expect(await settled(task.id)).toMatchObject({
      taskState: 'ready',
      checkoutMode: 'snapshot',
    });
  });

  it('chooses another name if a second backend reserves the selected path', async () => {
    const [competitor] = await db
      .insert(schema.workspaces)
      .values({
        repoId: repo.id,
        name: 'Concurrent setup',
        path: '',
        taskState: 'preparing',
        linkStatus: 'unlinked',
      })
      .returning();
    const original = fs.lstat.bind(fs);
    let contended = false;
    const stat = jest.spyOn(fs, 'lstat').mockImplementation((async (
      ...args: Parameters<typeof fs.lstat>
    ) => {
      if (!contended && String(args[0]).endsWith('/repo-1')) {
        contended = true;
        await db.insert(schema.taskReservations).values({
          taskId: competitor.id,
          repositoryKey: await gitService.repositoryKey(repoPath),
          branchName: 'other-branch',
          path: String(args[0]),
        });
      }
      return original(...args);
    }) as typeof fs.lstat);
    let task: Awaited<ReturnType<typeof create>>;
    try {
      task = await create('concurrent-path');
    } finally {
      stat.mockRestore();
    }
    expect(task).toMatchObject({
      taskState: 'ready',
      path: join(root, '.worktrees', 'repo', 'repo-2'),
    });
  });

  it('preserves storage errors rather than disguising them as reservation conflicts', async () => {
    sqlite.exec(`CREATE TRIGGER reject_lease BEFORE INSERT ON task_reservations
      BEGIN SELECT RAISE(ABORT, 'reservation storage unavailable'); END;`);
    const task = await create('storage-failure');
    expect(task).toMatchObject({
      taskState: 'failed',
      error: {
        message: expect.stringContaining('reservation storage unavailable'),
      },
    });
    expect(task.error?.code).not.toBe('environment_reserved');
    expect(await new WorktreesService().listWorktrees(repoPath)).toHaveLength(
      1,
    );
  });
  it('does not declare a failed checkout successful merely because Git registered the directory', async () => {
    const hooksPath = join(root, 'hooks'); await mkdir(hooksPath);
    await writeFile(join(hooksPath, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await worktreeSimpleGit(repoPath).addConfig('core.hooksPath', hooksPath);
    const task = await create('checkout-hook-failure');
    expect(task.taskState).toBe('failed');
    const [lease] = await db.select().from(schema.taskReservations).where(eq(schema.taskReservations.taskId, task.id));
    expect(lease).toBeDefined();
    expect(await new WorktreesService().listWorktrees(repoPath)).toHaveLength(2);
    await worktreeSimpleGit(repoPath).raw(['config', '--unset', 'core.hooksPath']);
    await service.retry(task.id);
    expect(await settled(task.id)).toMatchObject({ taskState: 'ready', path: lease.path });
  });

  it.each(['environment_missing', 'legacy'])(
    'recovers a %s missing checkout at the latest branch commit and keeps history',
    async (kind) => {
      const task = await create('recover-missing');
      await writeFile(join(task.path, 'committed.txt'), 'newer branch work');
      await worktreeSimpleGit(task.path).raw(['add', '.']);
      await worktreeSimpleGit(task.path).raw([
        'commit',
        '-m',
        'Work after task creation',
      ]);
      const latest = await gitService.resolve(task.path, 'HEAD');
      await worktreeSimpleGit(repoPath).raw(['worktree', 'remove', task.path]);
      await db
        .update(schema.workspaces)
        .set({
          linkStatus: 'unlinked',
          taskState: 'failed',
          poolWorktreeId: null,
          taskError: JSON.stringify(
            kind === 'legacy'
              ? {
                  message:
                    'The task worktree is missing. Reopen or choose another worktree.',
                }
              : { code: 'environment_missing', message: 'Missing checkout' },
          ),
        })
        .where(eq(schema.workspaces.id, task.id));
      expect((await service.get(task.id)).error?.code).toBe(
        'environment_missing',
      );
      await Promise.all([service.retry(task.id), service.retry(task.id)]);
      const restored = await settled(task.id);
      expect(restored).toMatchObject({
        taskState: 'ready',
        taskBranch: 'recover-missing',
        startingCommit: task.startingCommit,
      });
      expect(await gitService.resolve(restored.path, 'HEAD')).toBe(latest);
      expect(await readFile(join(restored.path, 'committed.txt'), 'utf8')).toBe(
        'newer branch work',
      );
      expect(restored.sessions[0]).toMatchObject({
        id: task.sessions[0].id,
        worktreePath: restored.path,
        transcriptWorktreePath: task.path,
      });
      expect(await new WorktreesService().listWorktrees(repoPath)).toHaveLength(
        2,
      );
    },
  );

  it.each(['clean', 'dirty', 'busy'])(
    'revalidates an interrupted checkout before the pool row exists (%s)',
    async (kind) => {
      sqlite.exec(`CREATE TRIGGER reject_pool BEFORE INSERT ON repo_worktrees
        BEGIN SELECT RAISE(ABORT, 'pool insert interrupted'); END;`);
      const task = await create('interrupted-pool');
      expect(task.taskState).toBe('failed');
      const [lease] = await db
        .select()
        .from(schema.taskReservations)
        .where(eq(schema.taskReservations.taskId, task.id));
      sqlite.exec('DROP TRIGGER reject_pool');
      if (kind === 'dirty')
        await writeFile(join(lease.path, 'keep.txt'), 'unsaved work');
      if (kind === 'busy')
        actions.getRunningCount.mockResolvedValue({ count: 1 });
      try {
        if (kind === 'busy') {
          await expect(service.retry(task.id)).rejects.toMatchObject({
            response: { code: 'environment_busy' },
          });
          expect((await service.record(task.id)).taskState).toBe('failed');
          return;
        }
        await service.retry(task.id);
        const retried = await settled(task.id);
        expect(retried).toMatchObject(
          kind === 'clean'
            ? { taskState: 'ready', path: lease.path }
            : {
                taskState: 'failed',
                error: {
                  code:
                    kind === 'dirty'
                      ? 'worktree_not_clean'
                      : 'environment_busy',
                },
              },
        );
        expect(
          await new WorktreesService().listWorktrees(repoPath),
        ).toHaveLength(2);
        if (kind === 'dirty')
          expect(await readFile(join(lease.path, 'keep.txt'), 'utf8')).toBe(
            'unsaved work',
          );
      } finally {
        actions.getRunningCount.mockResolvedValue({ count: 0 });
      }
    },
  );

  it('offers the saved revision when a missing checkout also lost its branch', async () => {
    const task = await create('deleted-branch');
    await worktreeSimpleGit(repoPath).raw(['worktree', 'remove', task.path]);
    await worktreeSimpleGit(repoPath).raw(['branch', '-D', 'deleted-branch']);
    await service.get(task.id);
    await service.retry(task.id);
    const failed = await settled(task.id);
    expect(failed).toMatchObject({
      taskState: 'failed',
      error: { code: 'branch_missing', savedCommit: task.startingCommit },
    });
    await service.retry(task.id, {
      mode: 'new',
      baseRef: failed.error!.savedCommit as string,
      branchName: 'deleted-branch',
    });
    expect(await settled(task.id)).toMatchObject({
      taskState: 'ready',
      taskBranch: 'deleted-branch',
    });
  });

  it('recovers after manual folder deletion without leaving the branch checked out elsewhere', async () => {
    const task = await create('manually-removed');
    await rm(task.path, { recursive: true });
    expect(
      await worktreeSimpleGit(repoPath).raw([
        'worktree',
        'list',
        '--porcelain',
      ]),
    ).toContain(task.path);
    await service.get(task.id);
    await service.retry(task.id);
    const restored = await settled(task.id);
    expect(restored).toMatchObject({
      taskState: 'ready',
      taskBranch: 'manually-removed',
    });
    expect(restored.sessions[0].id).toBe(task.sessions[0].id);
    expect(await gitService.status(restored.path)).toMatchObject({
      branch: 'manually-removed',
    });
  });
  it.each(['branch', 'snapshot'] as const)('recovers the last registered %s revision after manual checkout changes', async (checkoutMode) => {
    const task = await create('original-branch', { checkoutMode });
    const git = worktreeSimpleGit(task.path);
    if (checkoutMode === 'branch') await git.raw(['checkout', '-b', 'user-switched-branch']);
    await writeFile(join(task.path, 'latest.txt'), 'Keep the latest committed work');
    await git.raw(['add', '.']); await git.raw(['commit', '-m', 'Commit after checkout change']);
    const head = await gitService.resolve(task.path, 'HEAD');
    await rm(task.path, { recursive: true }); await service.get(task.id);
    await service.retry(task.id); const restored = await settled(task.id);
    expect(restored.taskState).toBe('ready');
    expect(await gitService.resolve(restored.path, 'HEAD')).toBe(head);
    expect(restored.startingCommit).toBe(task.startingCommit);
    if (checkoutMode === 'branch') expect(restored.taskBranch).toBe('user-switched-branch');
    expect(restored.sessions[0].id).toBe(task.sessions[0].id);
  });

  it('rejects consent for an old failure if setup changed before the recovery acquired its lock', async () => {
    jest.spyOn(allocator, 'allocate').mockRejectedValueOnce(new Error('Initial failure'));
    const task = await create('stale-recovery');
    await db.update(schema.workspaces).set({ taskError: JSON.stringify({ code: 'environment_busy' }) }).where(eq(schema.workspaces.id, task.id));
    await expect(service.retry(task.id, { confirmExternal: true }, task.taskError)).rejects.toThrow('setup changed');
    expect((await service.record(task.id)).taskState).toBe('failed');
  });

  it('keeps locked missing registrations and offers a revision snapshot', async () => {
    const task = await create('locked-missing');
    const git = worktreeSimpleGit(repoPath);
    await git.raw(['worktree', 'lock', task.path]);
    await rm(task.path, { recursive: true });
    await service.get(task.id);
    await service.retry(task.id);
    expect(await settled(task.id)).toMatchObject({
      taskState: 'failed',
      error: { code: 'checkout_unavailable', canSnapshot: true },
    });
    await service.retry(task.id, { checkoutMode: 'snapshot' });
    expect(await settled(task.id)).toMatchObject({
      taskState: 'ready',
      checkoutMode: 'snapshot',
    });
    // Git 2.25 omits lock status from the list output. Unlocking succeeds only
    // if the original worktree registration still exists and is locked.
    await git.raw(['worktree', 'unlock', task.path]);
  });

  it('skips missing paths still registered in Git even without a database lease', async () => {
    const removedPath = join(root, '.worktrees', 'repo', 'repo-1');
    await worktreeSimpleGit(repoPath).raw([
      'worktree',
      'add',
      '--detach',
      removedPath,
      'main',
    ]);
    await rm(removedPath, { recursive: true });
    const task = await create('after-stale-registration');
    expect(task).toMatchObject({
      taskState: 'ready',
      path: join(root, '.worktrees', 'repo', 'repo-2'),
    });
    expect(
      await worktreeSimpleGit(repoPath).raw([
        'worktree',
        'list',
        '--porcelain',
      ]),
    ).toContain(removedPath);
  });

  it('does not treat an access error as a free path', async () => {
    const original = fs.lstat.bind(fs);
    const stat = jest.spyOn(fs, 'lstat').mockImplementation((async (
      ...args: Parameters<typeof fs.lstat>
    ) => {
      if (String(args[0]).endsWith('/repo-1'))
        throw Object.assign(new Error('Access denied to worktree parent'), {
          code: 'EACCES',
        });
      return original(...args);
    }) as typeof fs.lstat);
    try {
      const task = await create('permission-error');
      expect(task).toMatchObject({
        taskState: 'failed',
        error: { message: expect.stringContaining('Access denied') },
      });
      expect(await db.select().from(schema.taskReservations)).toHaveLength(0);
    } finally {
      stat.mockRestore();
    }
  });

  it('can allocate elsewhere when an unrelated worktree cannot be accessed', async () => {
    const other = join(root, 'unreadable');
    await worktreeSimpleGit(repoPath).raw([
      'worktree',
      'add',
      '-b',
      'other',
      other,
    ]);
    const original = fs.realpath.bind(fs);
    const real = jest.spyOn(fs, 'realpath').mockImplementation((async (
      ...args: Parameters<typeof fs.realpath>
    ) => {
      if (String(args[0]) === other)
        throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
      return original(...args);
    }) as typeof fs.realpath);
    try {
      expect(await create('available-branch')).toMatchObject({
        taskState: 'ready',
      });
    } finally {
      real.mockRestore();
    }
  });

  it.each([true, false])(
    'does not move a missing assignment while its background work is still active (lease: %s)',
    async (hasLease) => {
      const task = await create('missing-with-background');
      const [lease] = await db.select().from(schema.taskReservations);
      if (!hasLease)
        await db
          .delete(schema.taskReservations)
          .where(eq(schema.taskReservations.taskId, task.id));
      await rm(task.path, { recursive: true });
      await service.get(task.id);
      hooks.getActivity.mockReturnValue({
        activityStatus: 'idle',
        backgroundActive: true,
      });
      await expect(service.retry(task.id)).rejects.toMatchObject({
        response: { code: 'environment_busy' },
      });
      expect(await db.select().from(schema.taskReservations)).toEqual(
        hasLease ? [lease] : [],
      );
    },
  );

  it('preserves new-branch setup when an availability failure occurred during preparation', async () => {
    jest.spyOn(allocator, 'allocate').mockRejectedValueOnce(
      new ConflictException({
        code: 'environment_missing',
        message: 'Storage unavailable during setup',
      }),
    );
    const task = await create('setup-availability');
    expect(task.taskState).toBe('failed');
    await service.retry(task.id);
    const ready = await settled(task.id);
    expect(ready).toMatchObject({
      taskState: 'ready',
      taskBranch: 'setup-availability',
    });
    expect(JSON.parse(ready.taskConfig!).mode).toBe('new');
  });

  it('releases the branch lease as soon as setup is ready, before any further task read', async () => {
    const task = await service.create(repo.id, {
      requestId: randomUUID(),
      mode: 'new',
      branchName: 'ready-lease',
      baseRef: 'main',
    });
    for (let attempt = 0; attempt < 300; attempt++) {
      if ((await service.record(task.id)).taskState !== 'preparing') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await service.record(task.id)).taskState).toBe('ready');
    expect(await db.select().from(schema.taskReservations)).toEqual([
      expect.objectContaining({ taskId: task.id, branchName: null }),
    ]);
  });

  it('previews release without changing ownership or stopping processes, and reports actual local edits', async () => {
    const task = await create('release-preview');
    const preview = await service.releasePreview(task.id);
    expect(preview).toMatchObject({
      alreadyReleased: false,
      cleanupRequired: false,
      task: { id: task.id },
      agents: 0,
    });
    expect(preview.checkoutToken).toMatch(/^[a-f0-9]{64}$/);
    expect(releaseSession).not.toHaveBeenCalled();
    expect((await service.record(task.id)).linkStatus).toBe('linked');
    await writeFile(join(task.path, 'new-edit.txt'), 'local edit');
    await expect(service.releasePreview(task.id)).rejects.toMatchObject({
      response: {
        code: 'worktree_not_clean',
        message: expect.stringContaining('local changes'),
      },
    });
    expect(releaseSession).not.toHaveBeenCalled();
  });

  it('coalesces slow preview scans and leaves the repository operation lock available', async () => {
    const task = await create('release-slow-preview');
    const originalStatus = gitService.status.bind(gitService);
    let finishScan!: () => void;
    const scan = new Promise<void>((resolve) => (finishScan = resolve));
    const status = jest
      .spyOn(gitService, 'status')
      .mockImplementationOnce(async (...args) => {
        await scan;
        return originalStatus(...args);
      });
    const first = service.releasePreview(task.id);
    const second = service.releasePreview(task.id);
    for (let attempt = 0; attempt < 100 && !status.mock.calls.length; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(status).toHaveBeenCalledTimes(1);
    await expect(
      gitService.exclusive(
        await gitService.repositoryKey(repoPath),
        async () => 'available',
      ),
    ).resolves.toBe('available');
    finishScan();
    expect(await first).toEqual(await second);
    status.mockRestore();
  });

  it('rejects an old confirmation after the task releases and reacquires a checkout', async () => {
    const task = await create('release-old-confirmation');
    const preview = await service.releasePreview(task.id);
    await service.releaseWorktree(task.id);
    await service.retry(task.id);
    await settled(task.id);
    releaseSession.mockClear();
    await expect(
      service.releaseWorktree(task.id, true, preview.checkoutToken),
    ).rejects.toMatchObject({ response: { code: 'checkout_changed' } });
    expect(releaseSession).not.toHaveBeenCalled();
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'ready',
      linkStatus: 'linked',
    });
  });

  it('still blocks new local edits after a successful preview', async () => {
    const task = await create('release-preview-race');
    const preview = await service.releasePreview(task.id);
    await writeFile(join(task.path, 'late-edit.txt'), 'keep');
    await expect(
      service.releaseWorktree(task.id, true, preview.checkoutToken),
    ).rejects.toMatchObject({ response: { code: 'worktree_not_clean' } });
    expect(releaseSession).not.toHaveBeenCalled();
  });

  it('allows retrying failed cleanup even when shutdown left local edits', async () => {
    const task = await create('release-preview-cleanup');
    releaseSession.mockRejectedValueOnce(new Error('shutdown failed'));
    await expect(service.releaseWorktree(task.id)).rejects.toThrow(
      'shutdown failed',
    );
    await writeFile(join(task.path, 'last-write.txt'), 'keep');
    const preview = await service.releasePreview(task.id);
    expect(preview.cleanupRequired).toBe(true);
    await expect(
      service.releaseWorktree(task.id, true, preview.checkoutToken),
    ).rejects.toMatchObject({ response: { code: 'worktree_not_clean' } });
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'ready',
      linkStatus: 'linked',
    });
  });

  it('reports an already released task without scanning its former checkout', async () => {
    const task = await create('release-preview-already');
    await service.releaseWorktree(task.id);
    const status = jest.spyOn(gitService, 'status');
    expect(await service.releasePreview(task.id)).toMatchObject({
      alreadyReleased: true,
    });
    expect(status).not.toHaveBeenCalled();
    status.mockRestore();
  });

  it('releases and reuses a checkout while preserving active task history, then resumes elsewhere', async () => {
    const task = await create('release-one');
    const sessionId = task.sessions[0].id;
    const released = await service.releaseWorktree(task.id);
    expect(released).toMatchObject({
      taskState: 'released',
      linkStatus: 'unlinked',
      archivedAt: null,
      taskBranch: 'release-one',
    });
    expect(released.sessions[0]).toMatchObject({
      id: sessionId,
      status: 'stopped',
      archivedByTask: false,
    });
    expect(stopSession).not.toHaveBeenCalled();
    expect(await db.select().from(schema.taskReservations)).toEqual([]);
    await expect(assertWorkspaceCanExecute(db, task.id)).rejects.toThrow();
    expect(await service.releaseWorktree(task.id)).toMatchObject({
      taskState: 'released',
    });
    const other = await create('release-two');
    expect(other.path).toBe(task.path);
    await service.retry(task.id);
    const resumed = await settled(task.id);
    expect(resumed).toMatchObject({
      taskState: 'ready',
      taskBranch: 'release-one',
    });
    expect(resumed.path).not.toBe(other.path);
    expect(resumed.sessions[0].id).toBe(sessionId);
    expect(resumed.sessions[0].worktreePath).toBe(resumed.path);
    expect(resumed.sessions[0].transcriptWorktreePath).toBe(task.path);
    expect(reactivateRuntime).toHaveBeenCalledWith(sessionId);
  });

  it('releases a missing directory without running Git in a replacement directory', async () => {
    const task = await create('release-missing');
    await rm(task.path, { recursive: true, force: true });
    expect(await service.releaseWorktree(task.id)).toMatchObject({
      taskState: 'released',
      linkStatus: 'unlinked',
      archivedAt: null,
    });
    expect(await db.select().from(schema.taskReservations)).toEqual([]);
  });

  it('does not restore manually archived conversations after release', async () => {
    const task = await create('release-archived');
    await db
      .update(schema.sessions)
      .set({ status: 'archived' })
      .where(eq(schema.sessions.id, task.sessions[0].id));
    await service.releaseWorktree(task.id);
    await service.retry(task.id);
    const resumed = await settled(task.id);
    expect(resumed.sessions[0]).toMatchObject({
      status: 'archived',
      archivedByTask: false,
    });
    expect(reactivateRuntime).not.toHaveBeenCalled();
  });

  it('rejects release when another conversation is working in the checkout', async () => {
    const task = await create('release-foreign');
    const [foreign] = await db
      .insert(schema.sessions)
      .values({
        repoId: repo.id,
        worktreePath: task.path,
        branchName: 'release-foreign',
      })
      .returning();
    hooks.getActivity.mockImplementation((...args: unknown[]) => ({
      activityStatus: args[0] === foreign.id ? 'working' : 'idle',
      backgroundActive: false,
    }));
    await expect(service.releaseWorktree(task.id, true)).rejects.toThrow(
      'another task or conversation',
    );
    expect(releaseSession).not.toHaveBeenCalled();
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'ready',
      linkStatus: 'linked',
    });
  });

  it('keeps a scheduled finish distinct from release', async () => {
    const task = await create('release-scheduled');
    await service.finishAfterTurn(task.id, task.sessions[0].id);
    await expect(service.releaseWorktree(task.id)).rejects.toThrow(
      'Cancel the scheduled task finish',
    );
    expect(releaseSession).not.toHaveBeenCalled();
    expect((await service.record(task.id)).taskFinishRequest).toBeTruthy();
    await service.cancelScheduledFinish(task.id, task.sessions[0].id);
  });

  it('does not let an unassigned idle conversation retain access to a released managed checkout', async () => {
    const task = await create('release-unassigned');
    await db.insert(schema.sessions).values({
      repoId: repo.id,
      worktreePath: task.path,
      branchName: 'release-unassigned',
    });
    await expect(service.releaseWorktree(task.id, true)).rejects.toThrow(
      'another task or conversation',
    );
    expect(releaseSession).not.toHaveBeenCalled();
  });

  it('recovers blocked release cleanup into an actionable failure after restart', async () => {
    const task = await create('release-restart');
    await db
      .update(schema.workspaces)
      .set({ taskState: 'releasing' })
      .where(eq(schema.workspaces.id, task.id));
    jest
      .spyOn(service, 'releaseWorktree')
      .mockRejectedValueOnce(new Error('Could not inspect checkout'));
    await (service as any).recover();
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await service.record(task.id)).taskState !== 'releasing') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'failed',
      linkStatus: 'linked',
      error: { code: 'release_failed' },
    });
    jest.restoreAllMocks();
  });

  it('does not stop processes or release ownership with untracked local edits', async () => {
    const task = await create('release-dirty');
    await writeFile(join(task.path, 'unsaved.txt'), 'keep me');
    await expect(service.releaseWorktree(task.id, true)).rejects.toMatchObject({
      response: { code: 'worktree_not_clean' },
    });
    expect(releaseSession).not.toHaveBeenCalled();
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'ready',
      linkStatus: 'linked',
      archivedAt: null,
    });
    expect(await readFile(join(task.path, 'unsaved.txt'), 'utf8')).toBe(
      'keep me',
    );
  });

  it('never detaches a parent repository after a checkout loses its Git metadata', async () => {
    const task = await create('release-parent');
    const nested = join(repoPath, 'empty-checkout');
    await mkdir(nested);
    await db
      .update(schema.workspaces)
      .set({ path: nested })
      .where(eq(schema.workspaces.id, task.id));
    await db
      .update(schema.repoWorktrees)
      .set({ path: nested })
      .where(eq(schema.repoWorktrees.id, task.poolWorktreeId!));
    await expect(service.releaseWorktree(task.id)).rejects.toMatchObject({
      response: { code: 'checkout_changed' },
    });
    expect(
      (
        await worktreeSimpleGit(repoPath).revparse(['--abbrev-ref', 'HEAD'])
      ).trim(),
    ).toBe('main');
    expect(releaseSession).not.toHaveBeenCalled();
  });

  it('never detaches a different repository that replaced a checkout at the same path', async () => {
    const task = await create('release-replaced');
    await rm(task.path, { recursive: true, force: true });
    await mkdir(task.path);
    const replacement = worktreeSimpleGit(task.path);
    await replacement.raw(['init']);
    await replacement.raw(['symbolic-ref', 'HEAD', 'refs/heads/unrelated']);
    await replacement.addConfig('user.name', 'Task tests');
    await replacement.addConfig('user.email', 'tasks@example.test');
    await replacement.raw(['commit', '--allow-empty', '-m', 'Replacement']);
    await expect(service.releaseWorktree(task.id)).rejects.toMatchObject({
      response: { code: 'checkout_changed' },
    });
    expect((await replacement.revparse(['--abbrev-ref', 'HEAD'])).trim()).toBe(
      'unrelated',
    );
    expect(releaseSession).not.toHaveBeenCalled();
  });

  it('never follows a managed checkout replaced by a symlink to the main checkout', async () => {
    const task = await create('release-symlink');
    await rm(task.path, { recursive: true, force: true });
    await symlink(repoPath, task.path, 'dir');
    await expect(service.releaseWorktree(task.id)).rejects.toMatchObject({
      response: { code: 'checkout_changed' },
    });
    expect(
      (
        await worktreeSimpleGit(repoPath).revparse(['--abbrev-ref', 'HEAD'])
      ).trim(),
    ).toBe('main');
    expect(releaseSession).not.toHaveBeenCalled();
  });

  it('requires explicit approval for running agents and preserves conversations when stopped', async () => {
    const task = await create('release-running');
    hooks.getStatus.mockReturnValue('working');
    await expect(service.releaseWorktree(task.id)).rejects.toMatchObject({
      response: { code: 'running_work', agents: 1 },
    });
    expect(releaseSession).not.toHaveBeenCalled();
    expect(await service.releaseWorktree(task.id, true)).toMatchObject({
      taskState: 'released',
      archivedAt: null,
    });
    expect(releaseSession).toHaveBeenCalledWith(task.sessions[0].id);
  });

  it('retains ownership and blocks execution when cleanup fails, then supports retry', async () => {
    const task = await create('release-cleanup');
    releaseSession.mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(service.releaseWorktree(task.id)).rejects.toThrow(
      'cleanup failed',
    );
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'failed',
      linkStatus: 'linked',
      error: { code: 'release_failed' },
    });
    await expect(assertWorkspaceCanExecute(db, task.id)).rejects.toThrow();
    await expect(service.retry(task.id)).rejects.toThrow(
      'Release this worktree again',
    );
    expect(await service.releaseWorktree(task.id)).toMatchObject({
      taskState: 'released',
    });
  });

  it('checks for edits written during shutdown and keeps the checkout', async () => {
    const task = await create('release-last-write');
    releaseSession.mockImplementationOnce(async () => {
      await writeFile(join(task.path, 'last-write.txt'), 'keep');
    });
    await expect(service.releaseWorktree(task.id)).rejects.toMatchObject({
      response: { code: 'worktree_not_clean' },
    });
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'ready',
      linkStatus: 'linked',
    });
    expect(reactivateRuntime).toHaveBeenCalledWith(task.sessions[0].id);
  });

  it('blocks release during a Git operation even when the working tree is clean', async () => {
    const task = await create('release-operation');
    const gitDir = (
      await worktreeSimpleGit(task.path).revparse(['--absolute-git-dir'])
    ).trim();
    await mkdir(join(gitDir, 'rebase-merge'));
    await expect(service.releaseWorktree(task.id)).rejects.toMatchObject({
      response: { code: 'worktree_not_clean' },
    });
    expect(releaseSession).not.toHaveBeenCalled();
  });

  it('rechecks checkout identity after the final release status scan before detaching', async () => {
    const task = await create('release-changed-during-status');
    const original = gitService.status.bind(gitService);
    const status = jest
      .spyOn(gitService, 'status')
      .mockImplementation(async (...args) => {
        const observation = await original(...args);
        if (args[1]?.persistIndex) {
          await rm(task.path, { recursive: true, force: true });
          await symlink(repoPath, task.path, 'dir');
        }
        return observation;
      });
    try {
      await expect(service.releaseWorktree(task.id)).rejects.toMatchObject({
        response: { code: 'checkout_changed' },
      });
    } finally {
      status.mockRestore();
    }
    expect(
      (
        await worktreeSimpleGit(repoPath).revparse(['--abbrev-ref', 'HEAD'])
      ).trim(),
    ).toBe('main');
    expect(await service.get(task.id)).toMatchObject({
      linkStatus: 'linked',
      poolWorktreeId: task.poolWorktreeId,
    });
    expect(
      await db
        .select()
        .from(schema.taskReservations)
        .where(eq(schema.taskReservations.taskId, task.id)),
    ).toHaveLength(1);
  });

  it('resumes a released detached commit and preserves it with a Git ref', async () => {
    const task = await create('release-snapshot');
    const git = worktreeSimpleGit(task.path);
    await git.raw(['checkout', '--detach']);
    await git.raw(['commit', '--allow-empty', '-m', 'Detached work']);
    const head = await git.revparse(['HEAD']);
    const released = await service.releaseWorktree(task.id);
    expect(released).toMatchObject({
      checkoutMode: 'snapshot',
      taskBranch: null,
      finalCommit: head,
    });
    expect(
      await worktreeSimpleGit(repoPath).revparse([
        `refs/elevenex/tasks/${task.id}/finish`,
      ]),
    ).toBe(head);
    await service.retry(task.id);
    const resumed = await settled(task.id);
    expect(resumed).toMatchObject({
      taskState: 'ready',
      checkoutMode: 'snapshot',
    });
    expect(await worktreeSimpleGit(resumed.path).revparse(['HEAD'])).toBe(head);
  });

  it('unassigns an external main checkout without detaching it', async () => {
    const task = await create('refs/heads/main', {
      mode: 'existing',
      confirmExternal: true,
    });
    expect(task.path).toBe(repoPath);
    expect(await service.releaseWorktree(task.id)).toMatchObject({
      taskState: 'released',
      linkStatus: 'unlinked',
    });
    expect(
      (
        await worktreeSimpleGit(repoPath).revparse(['--abbrev-ref', 'HEAD'])
      ).trim(),
    ).toBe('main');
  });

  it('recovers an interrupted release after detaching without losing the branch', async () => {
    const task = await create('release-recovery');
    const head = await worktreeSimpleGit(task.path).revparse(['HEAD']);
    await db
      .update(schema.workspaces)
      .set({ taskState: 'releasing', finalCommit: head })
      .where(eq(schema.workspaces.id, task.id));
    await worktreeSimpleGit(task.path).raw(['checkout', '--detach', head]);
    await (service as any).recover();
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await service.record(task.id)).taskState !== 'releasing') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'released',
      taskBranch: 'release-recovery',
    });
  });

  it('can finish a released task without touching its reused checkout', async () => {
    const task = await create('release-finish');
    await service.releaseWorktree(task.id);
    const other = await create('release-new-owner');
    const finished = await service.finish(task.id);
    expect(finished.archivedAt).toBeTruthy();
    expect(await service.get(other.id)).toMatchObject({
      taskState: 'ready',
      linkStatus: 'linked',
    });
    expect(
      (
        await worktreeSimpleGit(other.path).revparse(['--abbrev-ref', 'HEAD'])
      ).trim(),
    ).toBe('release-new-owner');
  });

  it.each([undefined, null])(
    'preserves saved setup when a validated confirmation retry contains absent fields (%s)',
    async (absent) => {
      jest.spyOn(allocator, 'allocate').mockRejectedValueOnce(
        new ConflictException({ code: 'worktree_limit_reached', count: 5, limit: 5 }),
      );
      const task = await create('confirmed-task', {
        environment: 'new',
        useSavedRef: true,
      });
      expect(task.error).toMatchObject({ code: 'worktree_limit_reached' });
      const saved = JSON.parse(task.taskConfig!);
      expect(saved.resolvedCommit).toBeTruthy();
      expect(await gitService.hasLocalBranch(repoPath, 'confirmed-task')).toBe(
        false,
      );

      // Use the route's DTO and production validation settings: optional class
      // fields become own properties even when the JSON body omits them.
      const [, metatype] = Reflect.getMetadata(
        'design:paramtypes',
        TasksController.prototype,
        'retry',
      );
      const patch = await new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }).transform(
        {
          confirmOverLimit: true,
          useSavedRef: false,
          branchName: absent,
          mode: absent,
        },
        { type: 'body', metatype },
      );
      await new TasksController(service).retry(String(task.id), patch);
      const ready = await settled(task.id);
      expect(ready).toMatchObject({
        taskState: 'ready',
        taskBranch: 'confirmed-task',
        startingCommit: saved.resolvedCommit,
        error: null,
      });
      expect(JSON.parse(ready.taskConfig!)).toMatchObject({
        branchName: saved.branchName,
        mode: saved.mode,
        baseRef: saved.baseRef,
        environment: saved.environment,
        confirmOverLimit: true,
        useSavedRef: false,
      });
      expect(await gitService.status(ready.path)).toMatchObject({
        branch: 'confirmed-task',
        head: saved.resolvedCommit,
      });
      expect(ready.sessions).toHaveLength(1);
    },
  );

  it('persists manual task order, retains concurrent tasks, and appends new tasks after reordering', async () => {
    const [first, second, concurrent] = await db
      .insert(schema.workspaces)
      .values([
        { repoId: repo.id, name: 'First', path: '/first' },
        { repoId: repo.id, name: 'Second', path: '/second' },
        {
          repoId: repo.id,
          name: 'Created in another window',
          path: '/concurrent',
        },
      ])
      .returning();
    expect(await service.move(repo.id, second.id, first.id)).toEqual({
      taskIds: [second.id, first.id, concurrent.id],
    });
    expect(
      (await service.list(repo.id, 'active', 1)).map((item) => item.id),
    ).toEqual([second.id]);
    expect(
      (await service.list(repo.id, 'active', 1, second.id)).map(
        (item) => item.id,
      ),
    ).toEqual([first.id]);
    expect(
      (await service.list(repo.id, 'active', 1, first.id)).map(
        (item) => item.id,
      ),
    ).toEqual([concurrent.id]);
    const latest = await create('newest');
    const rows = await db.select().from(schema.workspaces);
    expect(rows.sort(compareWorkspaceOrder).map((task) => task.id)).toEqual([
      second.id,
      first.id,
      concurrent.id,
      latest.id,
    ]);
    expect(await service.move(repo.id, second.id)).toEqual({
      taskIds: [first.id, concurrent.id, latest.id, second.id],
    });
    expect(await service.move(repo.id, first.id, first.id)).toEqual({
      taskIds: [first.id, concurrent.id, latest.id, second.id],
    });
    expect((await service.list(repo.id)).map((item) => item.id)).toEqual([
      first.id,
      concurrent.id,
      latest.id,
      second.id,
    ]);
  });

  it('rejects reordering the main checkout, finished tasks, and another repository’s tasks', async () => {
    const [otherRepo] = await db
      .insert(schema.repos)
      .values({
        projectId: repo.projectId,
        name: 'Other',
        path: '/other',
      })
      .returning();
    const [main, active, finished, foreign] = await db
      .insert(schema.workspaces)
      .values([
        {
          repoId: repo.id,
          name: 'Main checkout',
          path: repo.path,
          isDefault: true,
        },
        { repoId: repo.id, name: 'Active', path: '/active' },
        {
          repoId: repo.id,
          name: 'Finished',
          path: '/finished',
          archivedAt: new Date().toISOString(),
        },
        { repoId: otherRepo.id, name: 'Foreign', path: '/foreign' },
      ])
      .returning();
    const original = await db.select().from(schema.workspaces);
    for (const task of [main, finished, foreign])
      await expect(service.move(repo.id, task.id)).rejects.toThrow(
        'Only active tasks',
      );
    for (const target of [main, finished, foreign])
      await expect(service.move(repo.id, active.id, target.id)).rejects.toThrow(
        'no longer available',
      );
    expect(await db.select().from(schema.workspaces)).toEqual(original);
  });

  it('keeps a new task preparing when the pool reconciles before checkout allocation', async () => {
    let release!: () => void;
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    jest.spyOn(gitService, 'refresh').mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          release = () => resolve(null);
          entered();
        }),
    );
    const pool = new WorktreePoolService(
      db,
      new WorktreesService(),
      {} as SessionsService,
      {} as ProjectsService,
      hooks as unknown as ClaudeHooksService,
    );
    const task = await service.create(repo.id, {
      requestId: randomUUID(),
      mode: 'new',
      branchName: 'reconcile-during-setup',
      baseRef: 'main',
    });
    await entering;
    try {
      await pool.getWorktreeQuota(repo);
      expect(await service.get(task.id)).toMatchObject({
        taskState: 'preparing',
        path: '',
        error: null,
      });
    } finally {
      release();
    }
    expect(await settled(task.id)).toMatchObject({
      taskState: 'ready',
      linkStatus: 'linked',
      error: null,
    });
  });


  it('allocates a sixth worktree without confirmation when five are already registered', async () => {
    await db.insert(schema.appSettings).values({ id: 1, maxWorktreesPerRepo: 5 });
    const git = worktreeSimpleGit(repoPath);
    for (let index = 1; index <= 5; index++) {
      await git.raw(['worktree', 'add', '--detach', join(root, 'existing-' + index), 'main']);
    }

    const task = await create('sixth-worktree');

    expect(task).toMatchObject({
      taskState: 'ready',
      taskBranch: 'sixth-worktree',
      error: null,
    });
    const worktrees = await new WorktreesService().listWorktrees(repoPath);
    expect(worktrees).toHaveLength(7); // Main checkout plus six linked worktrees.
    expect(worktrees.find((worktree) => worktree.branch === 'sixth-worktree')).toBeDefined();
  });

  it('creates one task per request, with a stopped initial session and independent display name', async () => {
    const input: TaskSetup = {
      requestId: randomUUID(),
      mode: 'new',
      name: 'Investigate search',
      branchName: 'search-investigation',
      baseRef: 'main',
    };
    const [one, two] = await Promise.all([
      service.create(repo.id, input),
      service.create(repo.id, input),
    ]);
    expect(one.id).toBe(two.id);
    const task = await settled(one.id);
    expect(task).toMatchObject({
      name: 'Investigate search',
      taskBranch: 'search-investigation',
      taskState: 'ready',
      linkStatus: 'linked',
    });
    expect(task.sessions).toHaveLength(1);
    expect(task.sessions[0].status).toBe('created');
    await service.rename(task.id, 'Review search');
    expect((await gitService.status(task.path)).branch).toBe(
      'search-investigation',
    );
    expect(await db.select().from(schema.taskReservations)).toHaveLength(1);
  });

  it('reuses a clean environment without transferring archived conversations to its next task', async () => {
    const one = await create('first');
    const cleanupStarted = Promise.withResolvers<number>();
    const cleaned = Promise.withResolvers<void>();
    const unsubscribe = service.onFinishing(async taskId => {
      cleanupStarted.resolve(taskId);
      await cleaned.promise;
    });
    const closing = service.finish(one.id);
    try {
      expect(await cleanupStarted.promise).toBe(one.id);
      expect(await service.record(one.id)).toMatchObject({ taskState: 'finishing', linkStatus: 'linked' });
    } finally {
      unsubscribe();
      cleaned.resolve();
    }
    const finished = await closing;
    expect(finished).toMatchObject({
      linkStatus: 'unlinked',
      finalCommit: one.startingCommit,
    });
    expect((await gitService.status(one.path)).branch).toBeNull();
    expect(await gitService.hasLocalBranch(repoPath, 'first')).toBe(true);
    const two = await create('second');
    expect(two.id).not.toBe(one.id);
    expect(two.path).toBe(one.path);
    expect((await service.get(one.id)).sessions[0]).toMatchObject({
      workspaceId: one.id,
      status: 'archived',
    });
    expect(
      (await service.list(repo.id, 'finished')).map((task) => task.id),
    ).toEqual([one.id]);
    expect(
      await gitService.resolve(
        repoPath,
        `refs/elevenex/tasks/${one.id}/finish`,
      ),
    ).toBe(one.startingCommit);
    await service.reopen(one.id);
    const reopened = await settled(one.id);
    expect(reopened.id).toBe(one.id);
    expect(reopened.path).not.toBe(two.path);
    expect(reopened.sessions[0]).toMatchObject({
      workspaceId: one.id,
      worktreePath: reopened.path,
      transcriptWorktreePath: one.path,
      status: 'stopped',
    });
    expect(reactivateRuntime).toHaveBeenCalledWith(one.sessions[0].id);
  });

  it('reuses the free worktree closest to the target revision and inspects it once', async () => {
    const behind = await create('behind');
    const ahead = await create('ahead');
    const aheadGit = worktreeSimpleGit(ahead.path);
    await writeFile(join(ahead.path, 'feature.txt'), 'ahead\n');
    await aheadGit.add('feature.txt');
    await aheadGit.commit('Ahead');
    await service.finish(ahead.id);
    await service.finish(behind.id);
    expect(behind.poolWorktreeId).toBeLessThan(ahead.poolWorktreeId!);
    const status = jest.spyOn(gitService, 'status');
    const next = await create('next', { baseRef: 'ahead' });
    expect(next).toMatchObject({ taskState: 'ready', path: ahead.path });
    expect(
      status.mock.calls.filter(([path]) => path === ahead.path),
    ).toHaveLength(1);
    expect(await gitService.status(next.path)).toMatchObject({
      branch: 'next',
      dirty: false,
    });
  });

  it('clears the previous task context before opening a conversation in a reused worktree', async () => {
    const one = await create('old-context');
    await db
      .update(schema.worktreeContexts)
      .set({
        rootRef: 'old-comparison-root',
        contextSentence: 'This context belongs to the previous task.',
        generationStatus: 'ready',
        contextEnabled: false,
        generatedAt: '2026-04-24T08:00:00.000Z',
        lastUsedAt: '2026-04-24T09:00:00.000Z',
      })
      .where(eq(schema.worktreeContexts.worktreePath, one.path));
    await service.finish(one.id);
    const reset = jest.spyOn(worktreeContext, 'resetForTask');
    const openConversation = jest.spyOn(service, 'openConversation');

    const two = await create('fresh-context');

    expect(two).toMatchObject({ taskState: 'ready', path: one.path });
    expect(reset).toHaveBeenCalledWith(repo.id, one.path, two.startingCommit);
    expect(reset.mock.invocationCallOrder[0]).toBeLessThan(
      openConversation.mock.invocationCallOrder[0],
    );
    expect(two.sessions[0].hasInjectedWorktreeContext).toBe(false);
    expect(
      await worktreeContext.getCachedSnapshot(repo.id, two.path),
    ).toMatchObject({
      contextSentence: null,
      rootRef: two.startingCommit,
      generationStatus: 'idle',
      generatedAt: null,
      lastUsedAt: null,
      hasRecord: true,
      contextEnabled: true,
    });
  });

  it('summarizes only new task work when local main includes an unpushed previous task', async () => {
    const git = worktreeSimpleGit(repoPath);
    await git.raw(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    await db
      .update(schema.repos)
      .set({ preferredContextRootRef: 'origin/main' })
      .where(eq(schema.repos.id, repo.id));
    await writeFile(
      join(repoPath, 'previous-task.txt'),
      'Already merged locally',
    );
    await git.add('previous-task.txt');
    await git.commit('Merge previous task');

    const task = await create('new-task-context');
    const generate = jest
      .spyOn(worktreeContext as any, 'generateSentence')
      .mockResolvedValue('We are fixing the current task.');
    const clean = await worktreeContext.generate(repo.id, task.path, {
      provider: 'codex',
    });
    expect(clean).toMatchObject({
      rootRef: task.startingCommit,
      contextSentence: null,
      hasChanges: false,
    });
    expect(generate).not.toHaveBeenCalled();

    const taskGit = worktreeSimpleGit(task.path);
    await writeFile(join(task.path, 'current-task.txt'), 'Current task work');
    await taskGit.add('current-task.txt');
    await taskGit.commit('Current task changes');
    // Later base-branch changes must not alter the saved comparison either.
    await git.raw(['merge', '--ff-only', 'new-task-context']);
    await service.finish(task.id);
    await service.reopen(task.id);
    const reopened = await settled(task.id);
    await worktreeContext.generate(repo.id, reopened.path, {
      provider: 'codex',
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][1]).toMatchObject({
      resolvedRootRef: task.startingCommit,
      changedFiles: ['current-task.txt'],
      commits: [expect.objectContaining({ message: 'Current task changes' })],
    });
  });

  it('keeps existing branch work in context when adopting a branch', async () => {
    const git = worktreeSimpleGit(repoPath);
    await git.raw(['checkout', '-b', 'existing-work']);
    await writeFile(join(repoPath, 'existing.txt'), 'Existing work');
    await git.add('existing.txt');
    await git.commit('Existing branch changes');
    await git.raw(['checkout', 'main']);

    const task = await create('existing-work', { mode: 'existing' });
    const generate = jest
      .spyOn(worktreeContext as any, 'generateSentence')
      .mockResolvedValue('We are continuing existing work.');
    await worktreeContext.generate(repo.id, task.path, { provider: 'codex' });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][1]).toMatchObject({
      resolvedRootRef: 'main',
      changedFiles: ['existing.txt'],
      commits: [
        expect.objectContaining({ message: 'Existing branch changes' }),
      ],
    });
  });

  it('blocks context generation while checkout is paused and then summarizes only the new branch', async () => {
    const one = await create('previous-context-branch');
    const oldGit = worktreeSimpleGit(one.path);
    await writeFile(join(one.path, 'previous-task.txt'), 'Previous task work');
    await oldGit.raw(['add', 'previous-task.txt']);
    await oldGit.raw(['commit', '-m', 'Previous task changes']);
    const oldHead = await gitService.resolve(one.path, 'HEAD');
    await db
      .update(schema.worktreeContexts)
      .set({
        rootRef: 'main',
        contextSentence: 'Previous task context.',
        generationStatus: 'ready',
      })
      .where(eq(schema.worktreeContexts.worktreePath, one.path));
    await service.finish(one.id);

    const rootGit = worktreeSimpleGit(repoPath);
    await rootGit.raw(['checkout', '-b', 'next-context-base', 'main']);
    await writeFile(join(repoPath, 'current-task.txt'), 'Current task work');
    await rootGit.raw(['add', 'current-task.txt']);
    await rootGit.raw(['commit', '-m', 'Current task changes']);
    await rootGit.raw(['checkout', 'main']);

    let releaseCheckout!: () => void;
    let reportPaused!: () => void;
    const checkoutGate = new Promise<void>((resolve) => {
      releaseCheckout = resolve;
    });
    const checkoutPaused = new Promise<void>((resolve) => {
      reportPaused = resolve;
    });
    const realStatus = gitService.status.bind(gitService);
    const internals = service as unknown as {
      update(id: number, values: { taskConfig?: string | null }): Promise<void>;
    };
    const realUpdate = internals.update.bind(service);
    let paused = false;
    // Pause once the branch exists, immediately before the checkout changes.
    const updateSpy = jest
      .spyOn(internals, 'update')
      .mockImplementation(async (id, values) => {
        await realUpdate(id, values);
        if (
          !paused &&
          values.taskConfig &&
          (JSON.parse(values.taskConfig) as TaskSetup).branchPrepared &&
          (await service.record(id)).taskBranch === 'current-context-branch'
        ) {
          paused = true;
          reportPaused();
          await checkoutGate;
        }
      });
    const collect = jest.spyOn(worktreeContext as any, 'collectBranchContext');
    const generateSentence = jest
      .spyOn(worktreeContext as any, 'generateSentence')
      .mockResolvedValue('Current task context.');
    const task = await service.create(repo.id, {
      requestId: randomUUID(),
      mode: 'new',
      branchName: 'current-context-branch',
      baseRef: 'next-context-base',
    });
    try {
      await checkoutPaused;
      expect(await realStatus(one.path)).toMatchObject({
        branch: null,
        head: oldHead,
      });
      // Requests arrive while the worktree still contains the previous branch.
      const snapshots = await Promise.all([
        worktreeContext.generate(repo.id, one.path, {
          provider: 'codex',
          force: true,
          rootRef: 'main',
        }),
        worktreeContext.getSnapshot(repo.id, one.path),
        worktreeContext.getCachedSnapshot(repo.id, one.path),
      ]);
      for (const snapshot of snapshots)
        expect(snapshot).toMatchObject({
          contextSentence: null,
          canGenerate: false,
          contextEnabled: false,
          hasRecord: false,
        });
      expect(collect).not.toHaveBeenCalled();
      expect(generateSentence).not.toHaveBeenCalled();
    } finally {
      releaseCheckout();
    }
    const ready = await settled(task.id);
    updateSpy.mockRestore();
    expect(ready).toMatchObject({ taskState: 'ready', path: one.path });
    expect(await realStatus(ready.path)).toMatchObject({
      branch: 'current-context-branch',
    });
    const generated = await worktreeContext.generate(repo.id, ready.path, {
      provider: 'codex',
      rootRef: 'main',
    });
    expect(generated).toMatchObject({
      contextSentence: 'Current task context.',
      generationStatus: 'ready',
    });
    expect(generateSentence).toHaveBeenCalledTimes(1);
    expect(generateSentence.mock.calls[0][1]).toMatchObject({
      changedFiles: ['current-task.txt'],
      commits: [expect.objectContaining({ message: 'Current task changes' })],
    });
  });

  it.each([
    'missing-git',
    'replacement',
    'symlink',
    'sibling-symlink',
  ] as const)(
    'finishes with an explicit retained assignment and never detaches a %s checkout',
    async (kind) => {
      const task = await create(`finish-${kind}`);
      let targetPath = repoPath;
      let expectedBranch = 'main';
      let assignedPath = task.path;
      if (kind === 'missing-git') {
        assignedPath = join(repoPath, 'nested-checkout');
        await worktreeSimpleGit(repoPath).raw([
          'worktree',
          'move',
          task.path,
          assignedPath,
        ]);
        await db
          .update(schema.workspaces)
          .set({ path: assignedPath })
          .where(eq(schema.workspaces.id, task.id));
        await db
          .update(schema.repoWorktrees)
          .set({ path: assignedPath })
          .where(eq(schema.repoWorktrees.id, task.poolWorktreeId!));
        await db
          .update(schema.taskReservations)
          .set({ path: assignedPath })
          .where(eq(schema.taskReservations.taskId, task.id));
        await rm(join(assignedPath, '.git'));
      } else if (kind === 'replacement') {
        await rm(task.path, { recursive: true, force: true });
        await mkdir(task.path);
        targetPath = task.path;
        expectedBranch = 'unrelated';
        const replacement = worktreeSimpleGit(targetPath);
        await replacement.raw(['init']);
        await replacement.raw(['symbolic-ref', 'HEAD', 'refs/heads/unrelated']);
        await replacement.addConfig('user.name', 'Task tests');
        await replacement.addConfig('user.email', 'tasks@example.test');
        await replacement.raw(['commit', '--allow-empty', '-m', 'Replacement']);
      } else {
        if (kind === 'sibling-symlink') {
          const sibling = await create('sibling-target');
          targetPath = sibling.path;
          expectedBranch = 'sibling-target';
        }
        await rm(task.path, { recursive: true, force: true });
        await symlink(targetPath, task.path, 'dir');
      }
      const status = jest.spyOn(gitService, 'status');
      const finished = await service.finish(task.id);
      expect(finished).toMatchObject({
        linkStatus: 'linked',
        poolWorktreeId: task.poolWorktreeId,
        error: {
          code: 'checkout_changed',
          message: expect.stringContaining('reserved'),
        },
      });
      expect(finished.archivedAt).toBeTruthy();
      expect(status).not.toHaveBeenCalled();
      status.mockRestore();
      expect(
        (
          await worktreeSimpleGit(targetPath).revparse(['--abbrev-ref', 'HEAD'])
        ).trim(),
      ).toBe(expectedBranch);
      expect(
        (
          await db
            .select()
            .from(schema.taskReservations)
            .where(eq(schema.taskReservations.taskId, task.id))
        )[0],
      ).toMatchObject({ path: assignedPath });
    },
  );

  it('retains the lease with an explicit error when finish cannot observe status', async () => {
    const task = await create('finish-unreadable');
    const status = jest
      .spyOn(gitService, 'status')
      .mockRejectedValueOnce(new Error('index unreadable'));
    const finished = await service.finish(task.id);
    status.mockRestore();
    expect(finished).toMatchObject({
      linkStatus: 'linked',
      error: { code: 'finish_observation_failed' },
    });
    expect(
      await db
        .select()
        .from(schema.taskReservations)
        .where(eq(schema.taskReservations.taskId, task.id)),
    ).toHaveLength(1);
    expect(
      (
        await worktreeSimpleGit(task.path).revparse(['--abbrev-ref', 'HEAD'])
      ).trim(),
    ).toBe('finish-unreadable');
  });

  it('rechecks checkout identity if the path changes during the finish status scan', async () => {
    const task = await create('finish-changed-during-status');
    const original = gitService.status.bind(gitService);
    const status = jest
      .spyOn(gitService, 'status')
      .mockImplementationOnce(async (...args) => {
        const observation = await original(...args);
        await rm(task.path, { recursive: true, force: true });
        await symlink(repoPath, task.path, 'dir');
        return observation;
      });
    expect(await service.finish(task.id)).toMatchObject({
      linkStatus: 'linked',
      error: { code: 'checkout_changed' },
    });
    status.mockRestore();
    expect(
      (
        await worktreeSimpleGit(repoPath).revparse(['--abbrev-ref', 'HEAD'])
      ).trim(),
    ).toBe('main');
    expect(
      await db
        .select()
        .from(schema.taskReservations)
        .where(eq(schema.taskReservations.taskId, task.id)),
    ).toHaveLength(1);
  });

  it('keeps local edits reserved and reopens them intact', async () => {
    const task = await create('dirty');
    await writeFile(join(task.path, 'notes.txt'), 'Investigation findings');
    expect(await service.finish(task.id)).toMatchObject({
      linkStatus: 'linked',
    });
    const next = await create('next');
    expect(next.path).not.toBe(task.path);
    await service.reopen(task.id);
    const reopened = await settled(task.id);
    expect(reopened).toMatchObject({ taskState: 'ready', path: task.path });
    expect((await gitService.status(task.path)).dirty).toBe(true);
    expect(await readFile(join(task.path, 'notes.txt'), 'utf8')).toBe(
      'Investigation findings',
    );
  });

  it.each([false, true])(
    'finishes and reopens the current branch after a user switch (dirty=%s)',
    async (dirty) => {
      const task = await create('original-task');
      const git = worktreeSimpleGit(task.path);
      await git.raw(['checkout', '-b', 'other-work']);
      await git.raw(['commit', '--allow-empty', '-m', 'User work']);
      const head = await gitService.resolve(task.path, 'HEAD');
      if (dirty)
        await writeFile(join(task.path, 'notes.txt'), 'Keep these notes');
      const finished = await service.finish(task.id);
      expect(finished).toMatchObject({
        linkStatus: dirty ? 'linked' : 'unlinked',
        taskBranch: 'other-work',
        checkoutMode: 'branch',
        finalCommit: head,
      });
      await service.reopen(task.id);
      const reopened = await settled(task.id);
      expect(reopened).toMatchObject({
        taskState: 'ready',
        taskBranch: 'other-work',
      });
      expect((await gitService.status(reopened.path)).branch).toBe(
        'other-work',
      );
      if (dirty)
        expect(await readFile(join(reopened.path, 'notes.txt'), 'utf8')).toBe(
          'Keep these notes',
        );
    },
  );

  it('finishes and reopens a detached revision after starting on a branch', async () => {
    const task = await create('original-task');
    const git = worktreeSimpleGit(task.path);
    await git.raw(['checkout', '--detach']);
    await git.raw(['commit', '--allow-empty', '-m', 'Detached work']);
    const head = await gitService.resolve(task.path, 'HEAD');
    expect(await service.finish(task.id)).toMatchObject({
      checkoutMode: 'snapshot',
      taskBranch: null,
      finalCommit: head,
    });
    await service.reopen(task.id);
    const reopened = await settled(task.id);
    expect(reopened.taskState).toBe('ready');
    expect(await gitService.status(reopened.path)).toMatchObject({
      branch: null,
      head,
    });
  });

  it('retains a clean worktree while a rebase is paused', async () => {
    const task = await create('paused-rebase');
    const git = worktreeSimpleGit(task.path);
    await writeFile(join(task.path, 'feature.txt'), 'Task work');
    await git.add('feature.txt');
    await git.commit('Task work');
    await worktreeSimpleGit(repoPath).raw([
      'commit',
      '--allow-empty',
      '-m',
      'Advance main',
    ]);
    await expect(
      git.raw(['rebase', '--exec', 'false', 'main']),
    ).rejects.toThrow();
    expect(await gitService.status(task.path)).toMatchObject({
      dirty: false,
      conflicts: false,
      branch: null,
    });
    expect(await service.finish(task.id)).toMatchObject({
      linkStatus: 'linked',
    });
    expect(await gitService.hasOperationInProgress(task.path)).toBe(true);
    await git.raw(['rebase', '--abort']);
  });

  it('detects detached terminals and retains the checkout when terminal shutdown fails', async () => {
    const task = await create('terminal-lifecycle');
    const [terminal] = await db
      .insert(schema.userTerminals)
      .values({
        workspaceId: task.id,
        worktreePath: task.path,
        name: 'Shell',
        shell: '/bin/sh',
      })
      .returning();
    terminals.hasTmuxSessionForTerminal.mockResolvedValue(true);
    expect((await service.finishPreview(task.id)).terminals).toBe(1);
    await expect(service.finish(task.id)).rejects.toThrow();
    terminals.destroy.mockRejectedValueOnce(
      new Error('Terminal could not stop'),
    );
    await expect(service.finish(task.id, true)).rejects.toThrow(
      'Terminal could not stop',
    );
    expect(terminals.destroy).toHaveBeenCalledWith(terminal.id, true);
    expect((await service.get(task.id)).archivedAt).toBeNull();
    expect((await gitService.status(task.path)).branch).toBe(
      'terminal-lifecycle',
    );
    terminals.hasTmuxSessionForTerminal.mockResolvedValue(false);
    const finished = await service.finish(task.id, true);
    expect(finished.archivedAt).toBeTruthy();
  });

  it('requires an explicit choice before adopting the main repository checkout', async () => {
    const task = await create('refs/heads/main', { mode: 'existing' });
    expect(task.error).toMatchObject({
      code: 'external_checkout',
      canSnapshot: true,
    });
    expect(task.path).toBe('');
    await service.retry(task.id, { confirmExternal: true });
    const ready = await settled(task.id);
    expect(ready.path).toBe(repoPath);
    expect(await service.finish(task.id)).toMatchObject({
      linkStatus: 'linked',
    });
    expect((await gitService.status(repoPath)).branch).toBe('main');
  });

  it('recovers an external existing branch in the same task only after confirmation and preserves local work', async () => {
    const git = worktreeSimpleGit(repoPath),
      externalPath = join(root, 'external');
    await git.raw([
      'worktree',
      'add',
      '-b',
      'existing-external',
      externalPath,
      'main',
    ]);
    await writeFile(
      join(externalPath, 'local-work.txt'),
      'Keep this local work',
    );
    const head = await gitService.resolve(externalPath, 'HEAD');
    const task = await create('existing-external', { mode: 'existing' });
    expect(task).toMatchObject({
      taskState: 'failed',
      path: '',
      error: {
        code: 'external_checkout',
        path: externalPath,
        canSnapshot: true,
      },
    });
    expect(await db.select().from(schema.taskReservations)).toHaveLength(0);
    await service.retry(task.id, { confirmExternal: true });
    const ready = await settled(task.id);
    expect(ready).toMatchObject({
      id: task.id,
      taskState: 'ready',
      path: externalPath,
      taskBranch: 'existing-external',
    });
    expect(await readFile(join(externalPath, 'local-work.txt'), 'utf8')).toBe(
      'Keep this local work',
    );
    expect(await gitService.resolve(externalPath, 'HEAD')).toBe(head);
    expect(ready.sessions).toHaveLength(1);
    expect(
      (await db.select().from(schema.workspaces)).filter(
        (row) => !row.isDefault,
      ),
    ).toHaveLength(1);
  });

  it('can recover at the committed revision without adopting or changing an external workspace', async () => {
    const git = worktreeSimpleGit(repoPath),
      externalPath = join(root, 'external');
    await git.raw([
      'worktree',
      'add',
      '-b',
      'existing-snapshot',
      externalPath,
      'main',
    ]);
    await writeFile(
      join(externalPath, 'local-only.txt'),
      'Uncommitted external work',
    );
    const head = await gitService.resolve(externalPath, 'HEAD');
    const task = await create('existing-snapshot', { mode: 'existing' });
    expect(task.error?.code).toBe('external_checkout');
    await service.retry(task.id, {
      checkoutMode: 'snapshot',
      environment: 'automatic',
    });
    const ready = await settled(task.id);
    expect(ready).toMatchObject({
      id: task.id,
      taskState: 'ready',
      checkoutMode: 'snapshot',
    });
    expect(ready.path).not.toBe(externalPath);
    expect(await gitService.status(ready.path)).toMatchObject({
      branch: null,
      head,
    });
    await expect(
      readFile(join(ready.path, 'local-only.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(externalPath, 'local-only.txt'), 'utf8')).toBe(
      'Uncommitted external work',
    );
    expect(await gitService.status(externalPath)).toMatchObject({
      branch: 'existing-snapshot',
      dirty: true,
      head,
    });
  });

  it('coalesces opening an empty task into one conversation', async () => {
    const task = await create('review');
    await db
      .delete(schema.sessions)
      .where(eq(schema.sessions.workspaceId, task.id));
    const [one, two] = await Promise.all([
      service.openConversation(task.id),
      service.openConversation(task.id),
    ]);
    expect(one.id).toBe(two.id);
    expect((await service.get(task.id)).sessions).toHaveLength(1);
    await service.finish(task.id);
    await expect(service.openConversation(task.id)).rejects.toThrow('Wait for');
  });

  it('adopts a migrated task with its observed branch, preserving its label and identity', async () => {
    const [legacy] = await db
      .insert(schema.workspaces)
      .values({
        repoId: repo.id,
        name: 'Old investigation',
        path: repoPath,
        taskRequestId: 'legacy-workspace-12',
        createdFromRef: 'an-old-base',
      })
      .returning();
    const observed = await service.get(legacy.id);
    expect(observed).toMatchObject({
      id: legacy.id,
      name: 'Old investigation',
      taskBranch: 'main',
      checkoutMode: 'branch',
      taskState: 'ready',
    });
    expect(
      await gitService.resolve(
        repoPath,
        `refs/elevenex/tasks/${legacy.id}/start`,
      ),
    ).toBe(observed.startingCommit);
    expect(
      (await service.rename(legacy.id, 'Review findings')).taskBranch,
    ).toBe('main');
  });

  it('offers the saved revision after a remote refresh fails without creating a branch first', async () => {
    const git = worktreeSimpleGit(repoPath);
    await git.raw([
      'remote',
      'add',
      'origin',
      join(root, 'unavailable-remote'),
    ]);
    const initial = await gitService.resolve(repoPath, 'main');
    await git.raw(['update-ref', 'refs/remotes/origin/main', initial]);
    const task = await create('offline-review', {
      baseRef: 'refs/remotes/origin/main',
    });
    expect(task.error).toMatchObject({
      code: 'fetch_failed',
      savedCommit: initial,
      reason: expect.any(String) as string,
      failure: expect.any(String) as string,
    });
    expect(task.error!.message).toContain(
      `The saved revision is ${initial.slice(0, 7)}`,
    );
    expect(await gitService.hasLocalBranch(repoPath, 'offline-review')).toBe(
      false,
    );
    await service.retry(task.id, { useSavedRef: true });
    const ready = await settled(task.id);
    expect(ready).toMatchObject({
      taskState: 'ready',
      startingCommit: initial,
    });
    // The stale base is recorded with its age, never used silently.
    expect(JSON.parse(ready.taskConfig!)).toMatchObject({
      useSavedRef: true,
      savedBase: { ref: 'refs/remotes/origin/main', commit: initial },
    });
    // The real Git failure is also in the bounded log file.
    expect(
      await readFile(join(root, 'logs', 'git-refresh.log'), 'utf8'),
    ).toContain('Could not refresh refs/remotes/origin/main in');
  });

  it('keeps an explicit saved-ref choice through the retry route and later retries', async () => {
    const git = worktreeSimpleGit(repoPath);
    await git.raw([
      'remote',
      'add',
      'origin',
      join(root, 'unavailable-remote'),
    ]);
    const initial = await gitService.resolve(repoPath, 'main');
    await git.raw(['update-ref', 'refs/remotes/origin/main', initial]);
    const task = await create('offline-retry', {
      baseRef: 'refs/remotes/origin/main',
    });
    expect(task.error).toMatchObject({ code: 'fetch_failed' });
    const refresh = jest.spyOn(gitService, 'refresh');
    // The first saved-ref attempt fails later, at checkout allocation.
    jest.spyOn(allocator, 'allocate').mockRejectedValueOnce(
      new ConflictException({
        code: 'worktree_limit_reached',
        count: 5,
        limit: 5,
      }),
    );
    const [, metatype] = Reflect.getMetadata(
      'design:paramtypes',
      TasksController.prototype,
      'retry',
    ) as [unknown, RetryTaskBody];
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const patch = (await pipe.transform(
      { useSavedRef: true },
      { type: 'body', metatype },
    )) as Parameters<TasksController['retry']>[1];
    await new TasksController(service).retry(String(task.id), patch);
    const failed = await settled(task.id);
    expect(failed.error).toMatchObject({ code: 'worktree_limit_reached' });
    expect(refresh).toHaveBeenLastCalledWith(
      repoPath,
      'refs/remotes/origin/main',
      true,
      expect.any(AbortSignal),
    );
    expect(JSON.parse(failed.taskConfig!)).toMatchObject({ useSavedRef: true });
    // A plain retry keeps the saved choice and its resolved revision.
    await service.retry(task.id, { confirmOverLimit: true });
    expect(await settled(task.id)).toMatchObject({
      taskState: 'ready',
      startingCommit: initial,
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('offers an independent pinned snapshot when another task owns the branch', async () => {
    const owner = await create('shared');
    const review = await create('shared', { mode: 'existing' });
    expect(review.error).toMatchObject({
      code: 'branch_in_use',
      existingTaskId: owner.id,
      canSnapshot: true,
    });
    await service.retry(review.id, { checkoutMode: 'snapshot' });
    const snapshot = await settled(review.id);
    expect(snapshot).toMatchObject({
      taskState: 'ready',
      checkoutMode: 'snapshot',
    });
    expect(snapshot.path).not.toBe(owner.path);
    expect((await gitService.status(snapshot.path)).branch).toBeNull();
    expect((await gitService.status(owner.path)).branch).toBe('shared');
    await service.finish(snapshot.id);
    await worktreeSimpleGit(owner.path).raw([
      'commit',
      '--allow-empty',
      '-m',
      'Advance',
    ]);
    await service.reopen(snapshot.id);
    const reopened = await settled(snapshot.id);
    expect((await gitService.status(reopened.path)).head).toBe(
      snapshot.startingCommit,
    );
  });

  it('serializes competing requests without allocating the same environment or branch', async () => {
    const [one, two] = await Promise.all([create('same'), create('same')]);
    expect([one.taskState, two.taskState].sort()).toEqual(['failed', 'ready']);
    expect((one.error || two.error)?.code).toBe('branch_exists');
    expect(await db.select().from(schema.taskReservations)).toHaveLength(1);
  });

  it('refreshes a selected remote branch and configures tracking without resetting a different local tip', async () => {
    const remotePath = join(root, 'remote');
    await mkdir(remotePath);
    await worktreeSimpleGit(remotePath).raw(['init', '--bare']);
    const git = worktreeSimpleGit(repoPath);
    await git.addRemote('upstream', remotePath);
    await git.raw(['push', 'upstream', 'main:review']);
    await git.raw(['fetch', 'upstream']);
    const remote = await create('refs/remotes/upstream/review', {
      mode: 'existing',
    });
    expect(remote).toMatchObject({ taskState: 'ready', taskBranch: 'review' });
    expect(
      (
        await git.raw([
          'for-each-ref',
          '--format=%(upstream:short)',
          'refs/heads/review',
        ])
      ).trim(),
    ).toBe('upstream/review');
    await service.finish(remote.id);
    await git.raw(['commit', '--allow-empty', '-m', 'New upstream revision']);
    await git.raw(['push', 'upstream', 'main:review']);
    const differing = await create('refs/remotes/upstream/review', {
      mode: 'existing',
    });
    expect(differing.error).toMatchObject({
      code: 'remote_differs',
      localBranch: 'review',
    });
    expect(await gitService.resolve(repoPath, 'refs/heads/review')).toBe(
      remote.startingCommit,
    );

    const basedOnRemote = await create('new-from-remote', {
      baseRef: 'refs/remotes/upstream/review',
    });
    expect(basedOnRemote).toMatchObject({
      taskState: 'ready',
      taskBranch: 'new-from-remote',
      startingCommit: await gitService.resolve(
        repoPath,
        'refs/remotes/upstream/review',
      ),
    });
  });

  it('starts a new branch at the committed tip of a branch held by an active task', async () => {
    const owner = await create('held-source');
    await worktreeSimpleGit(owner.path).raw([
      'commit',
      '--allow-empty',
      '-m',
      'Work on source',
    ]);
    await writeFile(join(owner.path, 'pending-edit.txt'), 'Uncommitted work');
    const source = await gitService.resolve(repoPath, 'refs/heads/held-source');

    const child = await create('new-from-held', {
      baseRef: 'refs/heads/held-source',
    });
    expect(child).toMatchObject({
      taskState: 'ready',
      taskBranch: 'new-from-held',
      startingCommit: source,
    });
    expect(child.path).not.toBe(owner.path);
    expect(await gitService.status(child.path)).toMatchObject({
      branch: 'new-from-held',
      head: source,
      dirty: false,
    });
    expect(await gitService.status(owner.path)).toMatchObject({
      branch: 'held-source',
      head: source,
      dirty: true,
    });
  });

  it('does not release an environment when process cleanup fails, and can retry safely', async () => {
    const task = await create('cleanup');
    hooks.getStatus.mockReturnValue('running');
    await expect(service.finish(task.id)).rejects.toMatchObject({
      response: { code: 'running_work' },
    });
    stopSession.mockRejectedValueOnce(new Error('Could not stop process'));
    await expect(service.finish(task.id, true)).rejects.toThrow(
      'Could not stop process',
    );
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'failed',
      linkStatus: 'linked',
      archivedAt: null,
    });
    expect(await db.select().from(schema.taskReservations)).toHaveLength(1);
    hooks.getStatus.mockReturnValue('idle');
    await service.finish(task.id, true);
    expect(await db.select().from(schema.taskReservations)).toHaveLength(0);
  });

  async function drainFinishes() {
    while ((service as any).deferredFinishes.size)
      await Promise.all([...(service as any).deferredFinishes.values()]);
  }

  function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  it('cancels a durable scheduled finish without changing the checkout or stopping processes', async () => {
    const task = await create('cancel-self-finish');
    const sessionId = task.sessions[0].id;
    await writeFile(join(task.path, 'notes.txt'), 'More work to do');
    await service.finishAfterTurn(task.id, sessionId);
    expect(await service.cancelScheduledFinish(task.id, sessionId)).toEqual({
      taskId: task.id,
      cancelled: true,
      finishScheduled: false,
    });
    expect(
      await service.cancelScheduledFinish(task.id, sessionId),
    ).toMatchObject({ cancelled: false, finishScheduled: false });
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    service.onModuleDestroy();
    service.onModuleInit();
    await (service as any).recover();
    await drainFinishes();
    expect(await service.record(task.id)).toMatchObject({
      taskFinishRequest: null,
      archivedAt: null,
      taskState: 'ready',
      linkStatus: 'linked',
    });
    expect(stopSession).not.toHaveBeenCalled();
    expect(await readFile(join(task.path, 'notes.txt'), 'utf8')).toBe(
      'More work to do',
    );
    expect(await db.select().from(schema.taskReservations)).toHaveLength(1);
  });

  it('cancels a finish already dispatched to the event loop', async () => {
    const task = await create('cancel-dispatched-finish');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId);
    hooks.emit('status-changed', { sessionId });
    expect((service as any).deferredFinishes.size).toBe(1);
    await service.cancelScheduledFinish(task.id, sessionId);
    await drainFinishes();
    expect(stopSession).not.toHaveBeenCalled();
    expect((await service.record(task.id)).archivedAt).toBeNull();
  });

  it('cancels a worker waiting on a repository lock before the lock is released', async () => {
    const task = await create('cancel-locked-finish');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId);
    const key = await gitService.repositoryKey(repoPath);
    const blocker = gate();
    const entered = gate();
    const blocked = gitService.exclusive(key, async () => {
      entered.release();
      await blocker.promise;
    });
    await entered.promise;
    const queued = gate();
    const original = gitService.exclusive.bind(gitService);
    const exclusive = jest
      .spyOn(gitService, 'exclusive')
      .mockImplementation((lockKey, operation) => {
        queued.release();
        return original(lockKey, operation);
      });
    try {
      hooks.emit('status-changed', { sessionId });
      await queued.promise;
      expect(
        await service.cancelScheduledFinish(task.id, sessionId),
      ).toMatchObject({ cancelled: true });
      expect((await service.record(task.id)).taskFinishRequest).toBeNull();
    } finally {
      exclusive.mockRestore();
      blocker.release();
      await blocked;
      await drainFinishes();
    }
    expect(stopSession).not.toHaveBeenCalled();
    expect((await service.record(task.id)).archivedAt).toBeNull();
  });

  it('honours cancellation during a slow process preview', async () => {
    const task = await create('cancel-preview-finish');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId, true);
    const entered = gate();
    const previewGate = gate();
    const preview = jest
      .spyOn(service, 'finishPreview')
      .mockImplementationOnce(async () => {
        entered.release();
        await previewGate.promise;
        return { agents: 0, terminals: 0, actions: 0 };
      });
    try {
      hooks.emit('status-changed', { sessionId });
      await entered.promise;
      await service.cancelScheduledFinish(task.id, sessionId);
    } finally {
      previewGate.release();
      await drainFinishes();
      preview.mockRestore();
    }
    expect(stopSession).not.toHaveBeenCalled();
    expect(await service.record(task.id)).toMatchObject({
      archivedAt: null,
      taskFinishRequest: null,
      taskError: null,
    });
  });

  it('ignores late preview failures from a cancelled job', async () => {
    const task = await create('cancel-late-preview-error');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId);
    const entered = gate();
    const previewGate = gate();
    const preview = jest
      .spyOn(service, 'finishPreview')
      .mockImplementationOnce(async () => {
        entered.release();
        await previewGate.promise;
        throw new Error('Preview failed after cancellation');
      });
    try {
      hooks.emit('status-changed', { sessionId });
      await entered.promise;
      await service.cancelScheduledFinish(task.id, sessionId);
    } finally {
      previewGate.release();
      await drainFinishes();
      preview.mockRestore();
    }
    expect(stopSession).not.toHaveBeenCalled();
    expect(await service.record(task.id)).toMatchObject({
      taskFinishRequest: null,
      taskError: null,
      taskState: 'ready',
      archivedAt: null,
    });
  });

  it('does not let an old cancelled job finish a new schedule or reuse its stop consent', async () => {
    const task = await create('reschedule-cancelled-finish');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId, true);
    const oldRequest = (await service.record(task.id)).taskFinishRequest!;
    await service.cancelScheduledFinish(task.id, sessionId);
    await service.finishAfterTurn(task.id, sessionId);
    const newRequest = (await service.record(task.id)).taskFinishRequest!;
    expect(newRequest.requestId).not.toBe(oldRequest.requestId);
    expect(newRequest.confirmStop).toBe(false);
    await service.finish(task.id, oldRequest.confirmStop, oldRequest);
    expect(stopSession).not.toHaveBeenCalled();
    expect((await service.record(task.id)).taskFinishRequest).toEqual(
      newRequest,
    );
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect(stopSession).toHaveBeenCalledTimes(1);
  });

  it('rejects cancellation by another conversation and after cleanup starts', async () => {
    const task = await create('cancel-finish-boundary');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId);
    await expect(
      service.cancelScheduledFinish(task.id, sessionId + 100),
    ).rejects.toMatchObject({ response: { code: 'finish_request_not_owned' } });
    expect((await service.record(task.id)).taskFinishRequest).not.toBeNull();
    const cleanupStarted = gate();
    const cleanupGate = gate();
    const originalStop = stopSession.getMockImplementation()!;
    stopSession.mockImplementationOnce(async (id: number) => {
      cleanupStarted.release();
      await cleanupGate.promise;
      await originalStop(id);
    });
    try {
      hooks.emit('status-changed', { sessionId });
      await cleanupStarted.promise;
      await expect(
        service.cancelScheduledFinish(task.id, sessionId),
      ).rejects.toMatchObject({ response: { code: 'finish_already_started' } });
    } finally {
      cleanupGate.release();
      await drainFinishes();
    }
    await expect(
      service.cancelScheduledFinish(task.id, sessionId),
    ).rejects.toMatchObject({ response: { code: 'finish_already_started' } });
    expect((await service.record(task.id)).archivedAt).not.toBeNull();
  });

  it('keeps the caller alive until its final reply and background work finish, then closes once', async () => {
    const task = await create('self-finish');
    const sessionId = task.sessions[0].id;
    hooks.getStatus.mockReturnValue('running');
    expect(await service.finishAfterTurn(task.id, sessionId)).toEqual({
      taskId: task.id,
      finishScheduled: true,
      afterSessionId: sessionId,
    });
    expect(stopSession).not.toHaveBeenCalled();
    expect((await service.record(task.id)).taskFinishRequest).toEqual({
      requestId: expect.any(String),
      sessionId,
      confirmStop: false,
    });
    hooks.getStatus.mockReturnValue('idle');
    hooks.getActivity.mockReturnValue({
      activityStatus: 'idle',
      backgroundActive: true,
    });
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect(stopSession).not.toHaveBeenCalled();
    hooks.getActivity.mockReturnValue({
      activityStatus: 'idle',
      backgroundActive: false,
    });
    hooks.emit('status-changed', { sessionId });
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect(stopSession).toHaveBeenCalledTimes(1);
    expect(await service.get(task.id)).toMatchObject({
      linkStatus: 'unlinked',
      taskFinishRequest: null,
      archivedAt: expect.any(String),
    });
    await service.reopen(task.id);
    await settled(task.id);
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect((await service.record(task.id)).archivedAt).toBeNull();
  });

  it('does not finish from the tool handler even when caller status is idle', async () => {
    const task = await create('idle-tool');
    await service.finishAfterTurn(task.id, task.sessions[0].id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopSession).not.toHaveBeenCalled();
    expect((await service.record(task.id)).archivedAt).toBeNull();
  });

  it('rechecks caller activity under the lock if a new turn starts before cleanup', async () => {
    const task = await create('resume-before-finish');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId);
    hooks.emit('status-changed', { sessionId });
    hooks.getStatus.mockReturnValue('running');
    await drainFinishes();
    expect(stopSession).not.toHaveBeenCalled();
    hooks.getStatus.mockReturnValue('idle');
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect((await service.record(task.id)).archivedAt).not.toBeNull();
  });

  it('does not use stop consent to interrupt a caller that resumes during a slow preview', async () => {
    const task = await create('slow-finish-preview');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId, true);
    const preview = jest.spyOn(service, 'finishPreview');
    preview.mockImplementationOnce(async () => {
      hooks.getStatus.mockReturnValue('running');
      return { agents: 1, terminals: 0, actions: 0 };
    });
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect(stopSession).not.toHaveBeenCalled();
    expect((await service.record(task.id)).taskFinishRequest).not.toBeNull();
    preview.mockRestore();
    hooks.getStatus.mockReturnValue('idle');
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect((await service.record(task.id)).archivedAt).not.toBeNull();
  });

  it('requires separate stop consent for other agents', async () => {
    const task = await create('other-work');
    const sessionId = task.sessions[0].id;
    await db.insert(schema.sessions).values({
      repoId: repo.id,
      workspaceId: task.id,
      worktreePath: task.path,
      branchName: task.taskBranch!,
    });
    hooks.getStatus.mockReturnValue('running');
    await expect(
      service.finishAfterTurn(task.id, sessionId),
    ).rejects.toMatchObject({ response: { code: 'running_work', agents: 1 } });
    expect((await service.record(task.id)).taskFinishRequest).toBeNull();
    expect(stopSession).not.toHaveBeenCalled();
    await service.finishAfterTurn(task.id, sessionId, true);
    hooks.getActivity.mockImplementation((id?: number) => ({
      activityStatus: id === sessionId ? 'idle' : 'running',
      backgroundActive: false,
    }));
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect(stopSession).toHaveBeenCalledTimes(2);
  });

  it('coalesces retries and accepts later explicit stop consent without losing it', async () => {
    const task = await create('retry-self-finish');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId);
    await service.finishAfterTurn(task.id, sessionId, true);
    await service.finishAfterTurn(task.id, sessionId);
    expect((await service.record(task.id)).taskFinishRequest).toEqual({
      requestId: expect.any(String),
      sessionId,
      confirmStop: true,
    });
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect(stopSession).toHaveBeenCalledTimes(1);
  });

  it('requires stop consent for a live terminal even though the caller will finish naturally', async () => {
    const task = await create('terminal-self-finish');
    await db.insert(schema.userTerminals).values({
      workspaceId: task.id,
      worktreePath: task.path,
      name: 'Shell',
      shell: '/bin/sh',
    });
    terminals.isAlive.mockReturnValue(true);
    await expect(
      service.finishAfterTurn(task.id, task.sessions[0].id),
    ).rejects.toMatchObject({
      response: { code: 'running_work', terminals: 1 },
    });
    expect((await service.record(task.id)).taskFinishRequest).toBeNull();
  });

  it('rejects a foreign requester and clears a request if its caller moves out of the task', async () => {
    const task = await create('membership');
    await expect(service.finishAfterTurn(task.id, 99999)).rejects.toThrow(
      'caller no longer belongs',
    );
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId);
    await db
      .update(schema.sessions)
      .set({ workspaceId: null })
      .where(eq(schema.sessions.id, sessionId));
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect(stopSession).not.toHaveBeenCalled();
    expect(await service.record(task.id)).toMatchObject({
      taskFinishRequest: null,
      archivedAt: null,
    });
  });

  it('recovers durable finish requests and retains dirty checkouts', async () => {
    const task = await create('recover-self-finish');
    await writeFile(join(task.path, 'notes.txt'), 'Keep these edits');
    await service.finishAfterTurn(task.id, task.sessions[0].id);
    service.onModuleDestroy();
    service.onModuleInit();
    await (service as any).recover();
    await drainFinishes();
    expect(await service.record(task.id)).toMatchObject({
      archivedAt: expect.any(String),
      taskFinishRequest: null,
      linkStatus: 'linked',
    });
    expect(await readFile(join(task.path, 'notes.txt'), 'utf8')).toBe(
      'Keep these edits',
    );
    expect(await db.select().from(schema.taskReservations)).toHaveLength(1);
  });

  it('records deferred cleanup failures and retains the checkout for explicit retry', async () => {
    const task = await create('failed-self-finish');
    const sessionId = task.sessions[0].id;
    await service.finishAfterTurn(task.id, sessionId);
    stopSession.mockRejectedValueOnce(new Error('Cleanup failed'));
    hooks.emit('status-changed', { sessionId });
    await drainFinishes();
    expect(await service.get(task.id)).toMatchObject({
      taskFinishRequest: null,
      archivedAt: null,
      linkStatus: 'linked',
      error: { code: 'finish_failed' },
    });
    await service.finish(task.id);
    expect((await service.record(task.id)).archivedAt).not.toBeNull();
  });

  it('restores a deleted branch from its saved final commit on an explicit retry', async () => {
    const task = await create('restore');
    await service.finish(task.id);
    await worktreeSimpleGit(repoPath).raw(['branch', '-D', 'restore']);
    await service.reopen(task.id);
    const missing = await settled(task.id);
    expect(missing.error).toMatchObject({ code: 'branch_missing' });
    await service.retry(task.id, {
      mode: 'new',
      branchName: 'restore',
      baseRef: missing.finalCommit!,
    });
    expect(await settled(task.id)).toMatchObject({
      taskState: 'ready',
      taskBranch: 'restore',
    });
  });

  it('generates valid readable branch suggestions', () => {
    expect(taskBranchSlug('Réview PR #42 — Search')).toBe(
      'review-pr-42-search',
    );
    expect(taskBranchSlug('a'.repeat(99) + ' / more')).toBe('a'.repeat(99));
  });

  it('allows branch switches and detached HEAD without losing files or reserving the original branch', async () => {
    const task = await create('intended');
    await writeFile(join(task.path, 'notes.txt'), 'Investigation notes');
    const git = worktreeSimpleGit(task.path);
    await git.raw(['checkout', '-b', 'unrelated']);
    await expect(assertWorkspaceCanExecute(db, task.id)).resolves.toMatchObject(
      { taskState: 'ready' },
    );
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'ready',
      error: null,
    });
    expect(
      (await db.select().from(schema.taskReservations))[0].branchName,
    ).toBeNull();
    const another = await create('intended', {
      mode: 'existing',
      branchName: 'intended',
    });
    expect(another.taskState).toBe('ready');
    expect(another.path).not.toBe(task.path);
    await git.raw(['checkout', '--detach']);
    await expect(assertWorkspaceCanExecute(db, task.id)).resolves.toMatchObject(
      { taskState: 'ready' },
    );
    expect(await readFile(join(task.path, 'notes.txt'), 'utf8')).toBe(
      'Investigation notes',
    );
  });

  it('recovers an old branch failure on retry without changing the checkout', async () => {
    const task = await create('intended');
    const git = worktreeSimpleGit(task.path);
    await git.raw(['checkout', '-b', 'unrelated']);
    await db
      .update(schema.workspaces)
      .set({
        taskState: 'failed',
        taskError: JSON.stringify({ code: 'branch_changed' }),
      })
      .where(eq(schema.workspaces.id, task.id));
    expect(await service.retry(task.id)).toMatchObject({
      taskState: 'ready',
      error: null,
    });
    expect((await gitService.status(task.path)).branch).toBe('unrelated');
  });

  it('recommends the repository default rather than a previously used base', async () => {
    await worktreeSimpleGit(repoPath).raw(['branch', 'release']);
    await db
      .update(schema.repos)
      .set({ taskBaseRef: 'refs/heads/release' })
      .where(eq(schema.repos.id, repo.id));
    expect((await service.defaults(repo.id)).baseRef).toBe('refs/heads/main');
    await create('from-release', { baseRef: 'refs/heads/release' });
    expect((await service.defaults(repo.id)).baseRef).toBe('refs/heads/main');
  });

  it('does not turn a transient observation error into a failed migrated task', async () => {
    const task = await create('legacy');
    await db
      .update(schema.workspaces)
      .set({
        taskConfig: null,
        taskBranch: null,
        startingCommit: null,
        taskRequestId: `legacy-workspace-${task.id}`,
      })
      .where(eq(schema.workspaces.id, task.id));
    const observation = jest
      .spyOn(systemPaths, 'worktreeSimpleGit')
      .mockReturnValueOnce({
        revparse: jest.fn(async () => {
          throw new Error('Git temporarily unavailable');
        }),
      } as never);
    try {
      expect(await service.get(task.id)).toMatchObject({
        taskState: 'ready',
        error: { code: 'checkout_unavailable' },
      });
    } finally {
      observation.mockRestore();
    }
    expect(
      (
        await db
          .select()
          .from(schema.workspaces)
          .where(eq(schema.workspaces.id, task.id))
      )[0],
    ).toMatchObject({ taskState: 'ready', taskError: null });
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'ready',
      taskBranch: 'legacy',
      error: null,
    });
  });
  it('keeps a legacy task usable through a rebase without recording a temporary snapshot', async () => {
    const mainGit = worktreeSimpleGit(repoPath);
    await writeFile(join(repoPath, 'shared.txt'), 'base\n');
    await mainGit.add('shared.txt');
    await mainGit.commit('Base file');
    const task = await create('intended');
    await db
      .update(schema.workspaces)
      .set({
        taskConfig: null,
        taskBranch: null,
        startingCommit: null,
        taskRequestId: `legacy-workspace-${task.id}`,
      })
      .where(eq(schema.workspaces.id, task.id));
    const taskGit = worktreeSimpleGit(task.path);
    await writeFile(join(task.path, 'shared.txt'), 'task edit\n');
    await taskGit.add('shared.txt');
    await taskGit.commit('Task edit');
    await writeFile(join(repoPath, 'shared.txt'), 'main edit\n');
    await mainGit.add('shared.txt');
    await mainGit.commit('Main edit');
    await expect(taskGit.raw(['rebase', 'main'])).rejects.toThrow();
    expect((await taskGit.revparse(['--abbrev-ref', 'HEAD'])).trim()).toBe(
      'HEAD',
    );
    await expect(assertWorkspaceCanExecute(db, task.id)).resolves.toMatchObject(
      { taskState: 'ready' },
    );
    expect(await service.get(task.id)).toMatchObject({
      taskState: 'ready',
      taskBranch: null,
      startingCommit: null,
      error: null,
    });
    expect((await taskGit.status()).conflicted).toContain('shared.txt');
    await taskGit.raw(['rebase', '--abort']);
    expect(await service.get(task.id)).toMatchObject({
      taskBranch: 'intended',
      checkoutMode: 'branch',
    });
    await expect(assertWorkspaceCanExecute(db, task.id)).resolves.toMatchObject(
      { taskState: 'ready' },
    );
  });

  it('only permits archived-project cleanup through confirmed project deletion', async () => {
    const task = await create('archived-project');
    await db
      .update(schema.projects)
      .set({ archivedAt: new Date().toISOString() })
      .where(eq(schema.projects.id, repo.projectId));
    assertProjectIsActive.mockRejectedValue(
      new ConflictException('Archived projects are read-only.'),
    );
    await expect(service.finish(task.id, true)).rejects.toThrow(
      'Archived projects are read-only.',
    );
    expect((await service.get(task.id)).archivedAt).toBeNull();
    const finished = await service.finish(task.id, true, undefined, {
      allowArchivedProject: true,
    });
    expect(finished.archivedAt).toBeTruthy();
    expect(stopSession).toHaveBeenCalled();
  });

  it('does not revive a deleted project when a cancelled task refresh returns', async () => {
    let release!: () => void;
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    jest.spyOn(gitService, 'refresh').mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          release = () => resolve(null);
          entered();
        }),
    );
    const task = await service.create(repo.id, {
      requestId: randomUUID(),
      mode: 'new',
      branchName: 'deleted-while-refreshing',
      baseRef: 'main',
    });
    await entering;
    try {
      await service.finish(task.id, true);
      await db
        .delete(schema.projects)
        .where(eq(schema.projects.id, repo.projectId));
    } finally {
      release();
    }
    // Drain the resumed refresh's microtasks, including its rejected record read.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(service.get(task.id)).rejects.toThrow('Task not found.');
    expect(
      await gitService.hasLocalBranch(repoPath, 'deleted-while-refreshing'),
    ).toBe(false);
    expect(await db.select().from(schema.workspaces)).toHaveLength(0);
  });

  it('reports a setup waiting for the repository checkout lock, then completes it', async () => {
    // Another setup in the same repository holds the checkout lock.
    const blocker = gate();
    const holding = gate();
    const held = gitService.exclusive(await gitService.repositoryKey(repoPath), async () => {
      holding.release();
      await blocker.promise;
    });
    await holding.promise;
    const queued = gate();
    const original = gitService.exclusive.bind(gitService);
    const exclusive = jest
      .spyOn(gitService, 'exclusive')
      .mockImplementation((lockKey, operation) => {
        queued.release();
        return original(lockKey, operation);
      });
    const preparing = await service.create(repo.id, {
      requestId: randomUUID(),
      mode: 'new',
      branchName: 'waits-for-checkout',
      baseRef: 'main',
    });
    try {
      await queued.promise;
      expect((await service.get(preparing.id)).preparationStage).toBe('waiting_for_checkout');
    } finally {
      exclusive.mockRestore();
      blocker.release();
      await held;
    }
    await Promise.allSettled([...(service as any).operations.values()]);
    expect(await service.get(preparing.id)).toMatchObject({ taskState: 'ready', preparationStage: null });
  });

  it('allows finishing other tasks and cancelling setup during a stalled remote refresh', async () => {
    const ready = await create('existing');
    let release!: () => void;
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    jest.spyOn(gitService, 'refresh').mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          release = () => resolve(null);
          entered();
        }),
    );
    const preparing = await service.create(repo.id, {
      requestId: randomUUID(),
      mode: 'new',
      branchName: 'waiting',
      baseRef: 'main',
    });
    await entering;
    expect((await service.get(preparing.id)).preparationStage).toBe(
      'refreshing_ref',
    );
    try {
      expect((await service.finish(ready.id)).archivedAt).toBeTruthy();
      expect((await service.finish(preparing.id)).archivedAt).toBeTruthy();
    } finally {
      release();
    }
    await Promise.allSettled([...(service as any).operations.values()]);
    expect(await service.get(preparing.id)).toMatchObject({
      taskState: 'ready',
      linkStatus: 'unlinked',
    });
    expect(await gitService.hasLocalBranch(repoPath, 'waiting')).toBe(false);
  });
});

type RetryTaskBody = new (...args: never[]) => unknown;
