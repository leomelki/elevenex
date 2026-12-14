import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import type { SessionsService } from '../sessions/sessions.service.js';
import { OrchestratorActivity } from './activity.service.js';
import { LeadPublications } from './lead-publications.service.js';
import { MessageStoreService } from './message-store.service.js';
import { OrchestratorsController } from './orchestrators.controller.js';
import type { OrchestratorsService } from './orchestrators.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { resolve } from 'node:path';
import { leadOperations } from '@elevenex/shared';
import * as schema from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorPlan, validatePlan } from './plan.service.js';
import { OrchestratorOwnership } from './ownership.service.js';
import { OrchestratorAgentActions } from './agent-actions.service.js';
import { OrchestratorHealth } from './health.service.js';
import { recordReportedUsage } from './usage.js';
import { TaskGitService } from '../tasks/task-git.service.js';
import type { GhCommandRunnerService } from '../github/gh-command-runner.service.js';
import { RepoContextResolverService } from '../github/repo-context-resolver.service.js';
import * as systemPaths from '../config/system-paths.js';
import {
  OrchestratorGitJobs,
  requiresGitApproval,
} from './git-jobs.service.js';
import {
  bindOrchestratorTurn,
  annotateTurn,
  leadChatCards,
} from './chat-records.js';
import { reportRoute } from './report-route.js';
import { SessionCompletionOutbox } from '../sessions/session-completion-outbox.js';
import { enqueue } from './orchestrator-events.js';
import { defaultLeadTitle } from './lead-title.js';
import { orchestratorAuthority, orchestratorCatalog } from '../mcp/tool-registry/orchestrator-authority.js';
import type { ToolContext } from '../mcp/tool-registry/tool.types.js';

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
  const host = task('snapshot', 'lead_checkout'),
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
      autonomy: 'ask',
      taskPreset: { provider: 'claude' },
      leadAgent: { provider: 'codex' },
    })
    .returning()
    .get();
  const board = new OrchestratorBoard(db),
    events = new NavigationEventsService(),
    decisions = new OrchestratorDecisions(board, events);
  return {
    db,
    sqlite,
    lead,
    board,
    decisions,
    plan: new OrchestratorPlan(board, decisions, events),
    ownership: new OrchestratorOwnership(board, events),
    task,
    session,
    hostSession,
    events,
  };
}
const draft = {
  entryKey: 'api',
  title: 'Implement API',
  brief: 'Add the endpoint',
  doneWhen: 'Tests pass',
  reportSpec: 'Checks',
  after: [],
  scope: ['apps/api'],
};
const raise = {
  kind: 'question' as const,
  question: 'Which region?',
  options: [{ label: 'West', suggested: true }, { label: 'East' }],
  brief: {
    title: 'Pick a region',
    summary: 'East is nearer our customers.',
    evidence: [],
  },
};
describe('durable orchestration', () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });
  afterEach(() => {
    h.events.onModuleDestroy();
    h.sqlite.close();
  });
  it('escalates the pending question once and withdraws it when its agent is stopped', async () => {
    const task = h.task('docs'),
      worker = h.session(task);
    const move = h.ownership.move(
      { taskId: task.id, expectedOwnershipVersion: 0, requestId: 'adopt' },
      h.lead.id,
    );
    const entry = h.board.entries(h.lead.id)[0];
    enqueue(h.db, h.lead, {
      kind: 'asked',
      key: 'overdue-question',
      sessionId: worker.id,
      entryId: entry.id,
      ownershipVersion: move.ownershipVersion,
      summary: 'Keep this wording?',
    });
    const overdue = new Date(Date.now() - 601000).toISOString();
    h.db
      .update(schema.sessionCompletionNotices)
      .set({ createdAt: overdue })
      .where(eq(schema.sessionCompletionNotices.kind, 'asked'))
      .run();
    h.db
      .insert(schema.orchestratorActivity)
      .values({
        sessionId: worker.id,
        orchestratorId: h.lead.id,
        entryId: entry.id,
        ownershipVersion: move.ownershipVersion,
        pendingKey: 'session:' + worker.id + ':action',
        pendingSince: overdue,
      })
      .run();
    const actions = {
      pending: () =>
        Promise.resolve({
          kind: 'question',
          id: 'action',
          title: 'Keep this wording?',
          options: [{ label: 'Keep' }],
        }),
    } as unknown as OrchestratorAgentActions;
    const health = new OrchestratorHealth(
      h.board,
      h.decisions,
      actions,
      h.events,
    );
    const sessions = new EventEmitter() as SessionsService;
    const monitor = new OrchestratorActivity(
      h.board, { listProviders: () => [] } as unknown as AgentRuntimeRegistryService,
      sessions, actions, h.decisions, h.events, new TaskGitService(), health,
    );
    try {
      monitor.onApplicationBootstrap();
      await health.check(() => {});
      await health.check(() => {});
      const { items } = h.decisions.list({});
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        escalatedBy: 'elevenex',
        sourceSessionId: worker.id,
        kind: 'question',
        question: 'Keep this wording?',
      });
      expect(h.board.row(h.lead.id).health).toBe('ok');
      expect(
        h.db
          .select()
          .from(schema.sessionCompletionNotices)
          .where(eq(schema.sessionCompletionNotices.kind, 'asked'))
          .get(),
      ).toMatchObject({ state: 'ready' });
      sessions.emit('session-turn-interrupted', { sessionId: worker.id });
      await health.check(() => {});
      expect(h.decisions.get(items[0].id).state).toBe('withdrawn');
      expect(h.decisions.list({}).items).toEqual([]);
      expect(h.board.row(h.lead.id).health).toBe('ok');
    } finally {
      monitor.onModuleDestroy();
      health.onModuleDestroy();
    }
  });
  it('enforces exact Git approval policy', () => {
    for (const mode of ['ask', 'auto', 'full'] as const)
      for (const action of ['merge', 'force_push', 'delete_branch'] as const)
        expect(requiresGitApproval(action, mode)).toBe(true);
    expect(requiresGitApproval('push', 'auto')).toBe(true);
    expect(requiresGitApproval('draft_pr', 'full')).toBe(false);
  });

  it('withdraws lead health alerts and keeps actual failure details and questions', () => {
    const reason = 'An actionable update has been waiting for ten minutes.';
    const { id, projectId, repoId, autonomy, taskPreset, leadAgent } = h.lead;
    const [stopped, failed] = h.db
      .insert(schema.orchestrators)
      .values([
        {
          projectId,
          repoId,
          autonomy,
          taskPreset,
          leadAgent,
          title: 'Stopped by user',
          goal: 'Build it',
          requestId: 'stopped',
          fingerprint: 'b',
          health: 'failed',
          error: 'The lead was stopped.',
        },
        {
          projectId,
          repoId,
          autonomy,
          taskPreset,
          leadAgent,
          title: 'Failed',
          goal: 'Build it',
          requestId: 'failed',
          fingerprint: 'c',
          health: 'failed',
          error: 'The lead turn failed.',
        },
      ])
      .returning()
      .all();
    h.db
      .update(schema.orchestrators)
      .set({ health: 'stuck', error: reason })
      .where(eq(schema.orchestrators.id, id))
      .run();
    const alert = (leadId: number, summary: string) =>
      h.decisions.raise(leadId, {
        kind: 'stuck',
        question: 'Lead stopped responding',
        options: [{ label: 'Retry' }],
        brief: { title: 'Lead needs attention', summary, evidence: [] },
        pendingActionKey: `health:${leadId}`,
        escalatedBy: 'elevenex',
      });
    const queued = alert(id, reason);
    const failure = alert(failed.id, 'The lead turn failed.');
    const question = h.decisions.raise(id, raise);

    h.sqlite.exec(
      readFileSync(
        resolve(__dirname, '../../drizzle/0075_retire_lead_queue_timeout_alerts.sql'),
        'utf8',
      ),
    );

    expect(h.decisions.get(queued.id).state).toBe('withdrawn');
    expect(h.board.row(id)).toMatchObject({ health: 'ok', error: null });
    expect(h.board.row(stopped.id)).toMatchObject({
      health: 'ok',
      error: null,
    });
    expect(h.board.row(failed.id).health).toBe('failed');
    expect(h.decisions.get(failure.id).state).toBe('withdrawn');
    expect(h.decisions.get(question.id).state).toBe('open');
  });

  it('records each cost report once and requires an explicit budget decision to resume', () => {
    const t = h.task('billable'),
      worker = h.session(t);
    h.ownership.move(
      { taskId: t.id, expectedOwnershipVersion: 0, requestId: 'adopt' },
      h.lead.id,
    );
    h.db
      .update(schema.orchestrators)
      .set({ budgetCents: 100 })
      .where(eq(schema.orchestrators.id, h.lead.id))
      .run();
    const event = {
      type: 'turn_usage',
      payload: {
        sessionId: worker.id,
        eventId: 'run',
        costUsd: 1.5,
        tokens: 300,
      },
    };
    recordReportedUsage(event, h.board, h.decisions, h.events);
    recordReportedUsage(event, h.board, h.decisions, h.events);
    expect(h.board.detail(h.lead.id)).toMatchObject({
      state: 'paused',
      spendUsd: 1.5,
      budgetUsd: 1,
    });
    const d = h.decisions.list({}).items[0];
    h.decisions.answer({
      decisionId: d.id,
      choice: 'approve',
      note: '',
      delegated: false,
      remember: false,
      requestId: 'raise',
      expectedVersion: d.version,
    });
    expect(h.board.detail(h.lead.id)).toMatchObject({
      state: 'active',
      budgetUsd: 2,
    });
  });

  it('offers Antigravity only to lead clients that can read the new provider', async () => {
    h.db.update(schema.orchestrators).set({
      leadAgent: { provider: 'antigravity' }, taskPreset: { provider: 'antigravity' },
    }).where(eq(schema.orchestrators.id, h.lead.id)).run();
    const registry = {
      listProviders: () => [{ id: 'claude' }, { id: 'antigravity' }],
      getProvider: () => ({}),
      listModelCatalogs: async () => [{ models: [], displayName: 'Harness' }],
    } as unknown as AgentRuntimeRegistryService;
    const settings = {
      findOne: async () => ({ defaultAgentProvider: 'antigravity' }),
      getInitialAgentProvider: () => 'antigravity',
      getAgentProviderDefaults: () => ({}),
    } as unknown as SettingsService;
    const controller = new OrchestratorsController({ board: h.board } as OrchestratorsService, registry, settings);
    await expect(controller.workStartAgentCatalog({ input: {} })).resolves.toMatchObject({
      provider: 'claude', leadProviders: ['claude'],
    });
    await expect(controller.workStartAgentCatalog({ input: {}, antigravityLeads: true })).resolves.toMatchObject({
      provider: 'antigravity', leadProviders: ['claude', 'antigravity'],
    });
    expect(controller.leadsGet({ input: h.lead.id, leadHostVersion: 1 })).toMatchObject({
      leadAgent: { provider: 'codex' }, taskPreset: { provider: 'claude' },
    });
    expect(controller.leadsGet({ input: h.lead.id, leadHostVersion: 1, antigravityLeads: true })).toMatchObject({
      leadAgent: { provider: 'antigravity' }, taskPreset: { provider: 'antigravity' },
    });
  });

  it('projects only a verified wake and keeps its notability and exact decision IDs with the native prompt', () => {
    const batch = '10000000-0000-4000-8000-000000000001';
    bindOrchestratorTurn(
      h.db,
      h.hostSession.id,
      'user',
      '[Elevenex lead update ' + batch + ']',
    );
    expect(leadChatCards(h.db, h.hostSession.id, 'user')).toEqual({});
    enqueue(h.db, h.lead, {
      kind: 'asked',
      key: 'test',
      summary: 'Use the new name?',
    });
    const outbox = new SessionCompletionOutbox(h.db),
      event = outbox.ready(h.hostSession.id)[0];
    const ids = outbox.claim(h.hostSession.id, [event.id], 'codex');
    outbox.bindWake(ids, batch);
    bindOrchestratorTurn(
      h.db,
      h.hostSession.id,
      'update',
      '[Elevenex lead update ' + batch + ']',
    );
    annotateTurn(h.db, h.hostSession.id, { decisionId: 12, notable: true });
    expect(leadChatCards(h.db, h.hostSession.id, 'update')).toMatchObject({
      leadDecisionIds: [12],
      leadUpdate: { notable: true, events: [{ id: event.id, kind: 'asked' }] },
    });
  });
  it('records a side-view handoff on the lead turn only for a currently owned task', async () => {
    const taskId = h.task('checkout').id;
    h.ownership.move({ taskId, expectedOwnershipVersion: 0, requestId: 'adopt' }, h.lead.id);
    bindOrchestratorTurn(h.db, h.hostSession.id, 'inspect', 'Review the checkout');
    const entry = h.board.entries(h.lead.id).find(row => row.taskId === taskId)!;
    const show = orchestratorCatalog('lead').find(tool => tool.name === 'show_user')!;
    const ctx = { agentSessionId: h.hostSession.id, services: { orchestrators: { board: h.board, ownership: h.ownership } } } as unknown as ToolContext;
    const request = { entryKey: entry.entryKey, ownershipVersion: entry.ownershipVersion, title: 'Review the checkout form', tool: 'browser' };
    await show.handler(request, ctx);
    expect(leadChatCards(h.db, h.hostSession.id, 'inspect').leadHandoff).toEqual({
      taskId, taskTitle: entry.title, ownershipVersion: entry.ownershipVersion, tool: 'browser', title: request.title,
    });
    await expect(show.handler({ ...request, ownershipVersion: 0 }, ctx)).rejects.toThrow();
    await expect(show.handler({ ...request, entryKey: 'foreign' }, ctx)).rejects.toThrow();
  });
  it('keeps a milestone reply visible while the goal and its tasks remain open', () => {
    h.ownership.move(
      { taskId: h.task('workshop').id, expectedOwnershipVersion: 0, requestId: 'adopt' },
      h.lead.id,
    );
    const sessionId = h.hostSession.id;
    const summary = 'The browser client is verified. ' + 'Evidence. '.repeat(60) + 'Server validation is pending.';
    enqueue(h.db, h.lead, {
      kind: 'completed',
      key: 'workshop-ready',
      summary,
      report: 'Private command receipts',
    });
    const outbox = new SessionCompletionOutbox(h.db);
    const event = outbox.ready(sessionId).find(row => row.kind === 'completed')!;
    const wakeId = '10000000-0000-4000-8000-000000000001';
    outbox.bindWake(outbox.claim(sessionId, [event.id], 'codex'), wakeId);
    bindOrchestratorTurn(h.db, sessionId, 'worker-update', `[Elevenex lead update ${wakeId}]`);
    const update = leadChatCards(h.db, sessionId, 'worker-update').leadUpdate;
    expect(update?.notable).toBe(false);
    expect(update?.events[0].summary).toBe(summary);
    expect(JSON.stringify(update)).not.toContain('Private command receipts');

    const notify = orchestratorCatalog('lead').find((tool) => tool.name === 'notify_user')!;
    const ctx = {
      agentSessionId: sessionId,
      services: { orchestrators: { callerRole: () => 'lead', board: h.board, decisions: h.decisions } },
    } as unknown as ToolContext;
    const message = 'The workshop is playable. Server validation is pending.';
    const result = orchestratorAuthority(notify, { message }, ctx);

    expect(result?.nextStep).toContain('final reply');
    expect(h.db.select().from(schema.orchestratorBriefs).all()).toMatchObject([
      { title: 'Milestone', summary: message },
    ]);
    expect(leadChatCards(h.db, sessionId, 'worker-update').leadUpdate).toMatchObject({
      notable: true,
      events: [{ id: event.id }],
    });
    const messages = new MessageStoreService(h.db);
    const publications = new LeadPublications(h.board, messages, h.events);
    expect(publications.finish(publications.latest(sessionId)!, undefined)).toBe(true);
    expect(messages.page({ leadId: h.lead.id }).messages.map(post => post.text)).toEqual([message]);
    expect(h.board.detail(h.lead.id)).toMatchObject({ state: 'active', total: 1, done: 0 });
    expect(h.board.row(h.lead.id).goalCompletedAt).toBeNull();
  });
  it('records a Pi lead wake and reconciles the turn through the saved harness', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const hostId = h.hostSession.id;
    h.db.update(schema.sessions).set({ activeAgentProvider: 'pi' })
      .where(eq(schema.sessions.id, hostId)).run();
    h.db.update(schema.orchestrators).set({ leadAgent: { provider: 'pi' } })
      .where(eq(schema.orchestrators.id, h.lead.id)).run();
    let runPhase = 'running';
    const runtime = Object.assign(new EventEmitter(), {
      getRuntimeState: jest.fn(async () => ({ runPhase, lastError: 'The provider could not load the model.' })),
    });
    const getProvider = jest.fn(() => runtime);
    const registry = { listProviders: () => [{ id: 'pi' }], getProvider } as unknown as AgentRuntimeRegistryService;
    const actions = {} as OrchestratorAgentActions;
    const health = new OrchestratorHealth(h.board, h.decisions, actions, h.events);
    const sessions = new EventEmitter() as SessionsService;
    const makeMonitor = () => new OrchestratorActivity(
      h.board, registry, sessions, actions,
      h.decisions, h.events, new TaskGitService(), health,
    );
    let monitor = makeMonitor();
    try {
      monitor.onApplicationBootstrap();
      enqueue(h.db, h.lead, { kind: 'asked', key: 'pi-wake', summary: 'Which option?' });
      const outbox = new SessionCompletionOutbox(h.db);
      const event = outbox.ready(hostId)[0];
      const wakeId = '10000000-0000-4000-8000-000000000001';
      outbox.bindWake(outbox.claim(hostId, [event.id], 'pi'), wakeId);
      runtime.emit('event', {
        type: 'message_start',
        payload: { sessionId: hostId, item: { id: 'native-user', kind: 'user', content: `[Elevenex lead update ${wakeId}]` } },
      });
      expect(leadChatCards(h.db, hostId, 'native-user')).toMatchObject({
        leadUpdate: { events: [{ id: event.id }] },
      });
      getProvider.mockClear();
      runtime.emit('event', { type: 'run_state', payload: { sessionId: hostId } });
      await jest.advanceTimersByTimeAsync(150);
      expect(getProvider).toHaveBeenCalledWith('pi');
      expect(h.board.summary(h.lead.id).thinking).toBe(true);
      sessions.emit('session-turn-interrupted', { sessionId: hostId });
      expect(h.board.row(h.lead.id).health).toBe('ok');

      monitor.onModuleDestroy();
      monitor = makeMonitor();
      monitor.onApplicationBootstrap();
      runtime.emit('event', {
        type: 'message_start',
        payload: { sessionId: hostId, item: { id: 'native-user', kind: 'user', content: `[Elevenex lead update ${wakeId}]` } },
      });
      runPhase = 'error';
      runtime.emit('event', { type: 'run_state', payload: { sessionId: hostId } });
      await jest.advanceTimersByTimeAsync(150);
      expect(h.board.row(h.lead.id)).toMatchObject({ health: 'ok', thinking: false });
      runtime.emit('event', {
        type: 'message_start',
        payload: { sessionId: hostId, item: { id: 'follow-up', kind: 'user', content: 'Continue the work.' } },
      });
      runtime.emit('event', { type: 'run_state', payload: { sessionId: hostId } });
      await jest.advanceTimersByTimeAsync(150);
      expect(h.board.row(h.lead.id)).toMatchObject({
        health: 'failed',
        error: 'The provider could not load the model.',
      });
      runPhase = 'idle';
      runtime.emit('event', { type: 'run_state', payload: { sessionId: hostId } });
      await jest.advanceTimersByTimeAsync(150);
      expect(h.board.row(h.lead.id).health).toBe('failed');
      runPhase = 'running';
      runtime.emit('event', { type: 'run_state', payload: { sessionId: hostId } });
      await jest.advanceTimersByTimeAsync(150);
      expect(h.board.row(h.lead.id)).toMatchObject({ health: 'ok', error: null });
      expect(h.decisions.list({}).items).toEqual([]);
    } finally {
      monitor.onModuleDestroy();
      health.onModuleDestroy();
      jest.useRealTimers();
    }
  });
  it('rechecks the exact push target and current owner before executing a desktop approval', async () => {
    const task = h.task('work');
    h.session(task);
    const branch = 'work',
      first = 'a'.repeat(40);
    h.db
      .update(schema.workspaces)
      .set({ taskBranch: branch })
      .where(eq(schema.workspaces.id, task.id))
      .run();
    const move = h.ownership.move(
      { taskId: task.id, expectedOwnershipVersion: 0, requestId: 'adopt' },
      h.lead.id,
    );
    let head = first;
    const raw = jest.fn((args: string[]) =>
      Promise.resolve(
        args[0] === 'remote'
          ? 'https://github.com/example/repo.git'
          : args[0] === 'ls-remote'
            ? head + '\trefs/heads/work'
            : '',
      ),
    );
    const gitClient = jest
      .spyOn(systemPaths, 'worktreeSimpleGit')
      .mockReturnValue({ raw } as unknown as ReturnType<
        typeof systemPaths.worktreeSimpleGit
      >);
    const git = new TaskGitService();
    jest.spyOn(git, 'repositoryKey').mockResolvedValue('repo');
    jest.spyOn(git, 'status').mockImplementation(() =>
      Promise.resolve({
        head,
        branch,
        dirty: false,
        conflicts: false,
      }),
    );
    const jobs = new OrchestratorGitJobs(
      h.board,
      h.ownership,
      h.decisions,
      git,
      {
        run: () => Promise.resolve('main'),
      } as unknown as GhCommandRunnerService,
      new RepoContextResolverService(),
      h.events,
    );
    try {
      const input = {
        taskId: task.id,
        ownershipVersion: move.ownershipVersion,
        action: 'push' as const,
        requestId: 'push',
      };
      const stale = jobs.propose(h.lead.id, { ...input, requestId: 'stale' });
      bindOrchestratorTurn(h.db, h.hostSession.id, 'new-turn', 'Changed direction');
      await expect(stale).rejects.toThrow('lead turn changed');
      expect(h.decisions.list({}).items).toHaveLength(0);
      const proposed = await jobs.propose(h.lead.id, input);
      expect(proposed.state).toBe('approval');
      expect(raw.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
      const d = h.decisions.get(proposed.decisionId!);
      expect(d.approvalAction?.summary).toContain(first.slice(0, 12));
      head = 'b'.repeat(40);
      h.decisions.answer({
        decisionId: d.id,
        choice: 'approve',
        delegated: false,
        remember: false,
        note: '',
        expectedVersion: d.version,
        requestId: 'answer',
      });
      await jobs.answer(d.id);
      expect((await jobs.propose(h.lead.id, input)).state).toBe('failed');
      expect(raw.mock.calls.some(([args]) => args[0] === 'push')).toBe(false);
      const next = await jobs.propose(h.lead.id, {
          ...input,
          requestId: 'new-push',
        }),
        approval = h.decisions.get(next.decisionId!);
      h.decisions.answer({
        decisionId: approval.id,
        choice: 'approve',
        delegated: false,
        remember: false,
        note: '',
        expectedVersion: approval.version,
        requestId: 'new-answer',
      });
      await Promise.all([jobs.answer(approval.id), jobs.answer(approval.id)]);
      expect(raw.mock.calls.filter(([args]) => args[0] === 'push')).toEqual([
        [['push', '--', 'origin', head + ':refs/heads/work']],
      ]);
    } finally {
      jobs.onModuleDestroy();
      gitClient.mockRestore();
    }
  });
  it('distinguishes a long command from inactivity and restarts the quiet budget when work resumes', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const userTask = h.task('commands'),
      session = h.session(userTask);
    h.ownership.move(
      { taskId: userTask.id, expectedOwnershipVersion: 0, requestId: 'adopt' },
      h.lead.id,
    );
    h.db
      .update(schema.orchestrators)
      .set({ quietBudgetSec: 1, longCommandBudgetSec: 3 })
      .where(eq(schema.orchestrators.id, h.lead.id))
      .run();
    const provider = Object.assign(new EventEmitter(), {
      getRuntimeState: () =>
        Promise.resolve({
          runPhase: 'running',
          sessionState: 'running',
        }),
    });
    const registry = {
      listProviders: () => [{ id: 'codex' }],
      getProvider: () => provider,
    } as unknown as AgentRuntimeRegistryService;
    const actions = {} as OrchestratorAgentActions,
      health = new OrchestratorHealth(h.board, h.decisions, actions, h.events);
    const monitor = new OrchestratorActivity(
      h.board,
      registry,
      new EventEmitter() as SessionsService,
      actions,
      h.decisions,
      h.events,
      new TaskGitService(),
      health,
    );
    const kinds = () =>
      h.db
        .select()
        .from(schema.sessionCompletionNotices)
        .all()
        .map((row) => row.kind);
    try {
      monitor.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(200);
      provider.emit('event', {
        type: 'tool_use',
        payload: {
          sessionId: session.id,
          item: { toolUseId: 'build', toolInput: { command: 'pnpm build' } },
        },
      });
      await jest.advanceTimersByTimeAsync(1600);
      expect(kinds()).not.toContain('quiet');
      await jest.advanceTimersByTimeAsync(1800);
      expect(kinds().filter((k) => k === 'long_command')).toHaveLength(1);
      expect(kinds()).not.toContain('quiet');
      provider.emit('event', {
        type: 'tool_result',
        payload: { sessionId: session.id, item: { toolUseId: 'build' } },
      });
      await jest.advanceTimersByTimeAsync(1500);
      expect(kinds().filter((k) => k === 'quiet')).toHaveLength(1);
      provider.emit('event', {
        type: 'message_delta',
        payload: { sessionId: session.id },
      });
      expect(
        h.db
          .select()
          .from(schema.orchestratorActivity)
          .where(eq(schema.orchestratorActivity.sessionId, session.id))
          .get()?.quietSinceMs,
      ).toBeNull();
    } finally {
      monitor.onModuleDestroy();
      health.onModuleDestroy();
      jest.useRealTimers();
    }
  });
  it('pages archived goals by closing time and never strands an adopted task when its lead disappears', () => {
    const archived = (requestId: string, closedAt: string) =>
      h.db
        .insert(schema.orchestrators)
        .values({
          projectId: h.lead.projectId,
          repoId: h.lead.repoId,
          title: requestId,
          goal: 'Finished work',
          autonomy: 'auto',
          taskPreset: { provider: 'codex' },
          leadAgent: { provider: 'codex' },
          requestId,
          fingerprint: requestId,
          state: 'closed',
          closedAt,
        })
        .returning()
        .get();
    const newest = archived('first', '2026-03-03'),
      older = archived('second', '2026-03-01'),
      sameTime = archived('third', '2026-03-03');
    const page = h.board.list({ state: 'closed', limit: 2 });
    expect(page.items.map((row) => row.id)).toEqual([sameTime.id, newest.id]);
    expect(
      h.board
        .list({ state: 'closed', cursor: page.nextCursor!, limit: 2 })
        .items.map((row) => row.id),
    ).toEqual([older.id]);
    expect(h.board.list({}).items.map((row) => row.id)).toEqual([h.lead.id]);
    const task = h.task('adopted');
    h.ownership.move(
      { taskId: task.id, expectedOwnershipVersion: 0, requestId: 'adopt' },
      h.lead.id,
    );
    h.db
      .delete(schema.orchestrators)
      .where(eq(schema.orchestrators.id, h.lead.id))
      .run();
    expect(
      h.db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, task.id))
        .get(),
    ).toMatchObject({ ownerOrchestratorId: null, ownershipVersion: 2 });
  });
  it('creates one escalation, freezes the brief, saves the exact choice and handles retries and conflicts', () => {
    const first = h.decisions.raise(h.lead.id, {
      ...raise,
      pendingActionKey: 'session:12:a',
      escalatedBy: 'elevenex',
    });
    const next = h.decisions.raise(h.lead.id, {
      ...raise,
      pendingActionKey: 'session:12:a',
      brief: { ...raise.brief, summary: 'Updated evidence.' },
    });
    expect(next.id).toBe(first.id);
    expect(next.briefId).not.toBe(first.briefId);
    expect(h.decisions.brief(first.briefId!).summary).toBe(raise.brief.summary);
    const input = {
      decisionId: next.id,
      expectedVersion: next.version,
      requestId: 'east',
      choice: 'East',
      note: '',
      delegated: false,
      remember: true,
    };
    expect(h.decisions.answer(input).decision.answer?.choice).toBe('East');
    expect(h.decisions.answer(input).status).toBe('answered');
    const other = h.decisions.answer({
      ...input,
      requestId: 'west',
      choice: 'West',
    });
    expect(other.status).toBe('conflict');
    expect(other.decision.answer?.choice).toBe('East');
    expect(h.decisions.list({}).items).toHaveLength(0);
    expect(
      h.db.select().from(schema.sessionCompletionNotices).all(),
    ).toHaveLength(1);
    expect(
      h.decisions.addRule(
        h.lead.id,
        next.id,
        'Prefer East',
        'Deployment region',
      ),
    ).toHaveLength(1);
  });
  it('lets the lead name its goal with a plan until the person renames it', () => {
    const goal =
      'Make refunds idempotent, add a refund limit per merchant, and document both for integrators';
    h.db
      .update(schema.orchestrators)
      .set({ goal, title: defaultLeadTitle(goal) })
      .where(eq(schema.orchestrators.id, h.lead.id))
      .run();
    const before = h.board.row(h.lead.id).version,
      revision = h.events.revision;
    expect(h.plan.set(h.lead.id, [draft], [], 'Refund safety').title).toBe(
      'Refund safety',
    );
    const named = h.board.row(h.lead.id);
    expect(named.title).toBe('Refund safety');
    expect(named.version).toBeGreaterThan(before);
    expect(h.events.orchestratorChangesSince(revision)?.ids).toContain(
      h.lead.id,
    );
    expect(
      leadOperations.leadsGet.result(h.board.detail(h.lead.id)).title,
    ).toBe('Refund safety');

    // A later plan cannot rename it again, and a person's rename is kept.
    h.plan.set(h.lead.id, [draft], [], 'Refunds');
    expect(h.board.row(h.lead.id).title).toBe('Refund safety');
    h.db
      .update(schema.orchestrators)
      .set({ title: 'Merchant refunds' })
      .where(eq(schema.orchestrators.id, h.lead.id))
      .run();
    expect(h.plan.set(h.lead.id, [draft], [], 'Refunds').title).toBe(
      'Merchant refunds',
    );
  });
  it('applies a plan title to a lead named by an earlier engine', () => {
    const goal =
      'Build the merchant dashboard with refunds, payouts and dispute timelines\nKeep exports working.';
    h.db
      .update(schema.orchestrators)
      .set({ goal, title: goal.split('\n')[0] })
      .where(eq(schema.orchestrators.id, h.lead.id))
      .run();
    h.plan.set(h.lead.id, [draft], [], 'Merchant dashboard');
    expect(h.board.row(h.lead.id).title).toBe('Merchant dashboard');
  });
  it('requires an exact batch approval and leaves later entries unapproved', () => {
    h.plan.set(h.lead.id, [
      draft,
      { ...draft, entryKey: 'ui', scope: ['apps/ui'] },
    ]);
    const batch = h.plan.start(h.lead.id, ['api']);
    const decision = h.decisions.get(batch.decisionId!);
    expect(h.board.detail(h.lead.id).entries.map((e) => e.queueReason)).toEqual(
      ['needs_approval', null],
    );
    expect(() =>
      h.decisions.answer({
        decisionId: decision.id,
        expectedVersion: decision.version,
        requestId: 'x',
        choice: 'start',
        note: '',
        delegated: true,
        remember: false,
      }),
    ).toThrow();
    h.decisions.answer({
      decisionId: decision.id,
      expectedVersion: decision.version,
      requestId: 'y',
      choice: 'start',
      note: '',
      delegated: false,
      remember: false,
    });
    expect(
      h.db
        .select()
        .from(schema.orchestratorPlanEntries)
        .all()
        .map((row) => row.approved),
    ).toEqual([true, false]);
    expect(
      leadOperations.leadsGet.result(h.board.detail(h.lead.id)).entries,
    ).toHaveLength(2);
  });
  it('releases the whole task transactionally and invalidates claimed notices at delivery', () => {
    const t = h.task('work'),
      agent = h.session(t);
    const receipt = h.ownership.move(
      { taskId: t.id, expectedOwnershipVersion: 0, requestId: 'adopt' },
      h.lead.id,
    );
    const e = h.board.entries(h.lead.id)[0];
    h.decisions.raise(h.lead.id, {
      ...raise,
      sourceSessionId: agent.id,
      entryId: e.id,
    });
    h.db
      .insert(schema.orchestratorMessages)
      .values({
        key: 'request',
        fingerprint: 'request',
        taskId: t.id,
        sessionId: agent.id,
        orchestratorId: h.lead.id,
        ownershipVersion: 1,
        text: 'Do a follow-up',
      })
      .run();
    enqueue(h.db, h.lead, {
      kind: 'completed',
      key: 'test',
      entryId: e.id,
      ownershipVersion: 1,
      sessionId: agent.id,
      summary: 'Done.',
    });
    const outbox = new SessionCompletionOutbox(h.db);
    const report = outbox
      .ready(h.hostSession.id)
      .find((n) => n.kind === 'completed')!;
    const ids = outbox.claim(h.hostSession.id, [report.id], 'codex');
    expect(outbox.mayDeliverLeadEvents(h.hostSession.id, ids)).toBe(true);
    const input = {
      taskId: t.id,
      expectedOwnershipVersion: receipt.ownershipVersion,
      requestId: 'release',
    };
    expect(h.ownership.move(input, null)).toMatchObject({
      withdrawnDecisions: 1,
      droppedQueuedMessages: 1,
      ownershipVersion: 2,
    });
    expect(h.ownership.move(input, null).ownershipVersion).toBe(2);
    expect(h.board.entries(h.lead.id)[0].stage).toBe('released');
    expect(outbox.mayDeliverLeadEvents(h.hostSession.id, ids)).toBe(false);
    expect(() =>
      h.ownership.move({ ...input, requestId: 'stale' }, h.lead.id),
    ).toThrow(/ownership changed/i);
    expect(
      h.db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.id, agent.id))
        .get()?.status,
    ).toBe('active');
  });
  it('keeps pages bounded and checks dependencies and report routing', () => {
    expect(() =>
      validatePlan([{ ...draft, after: ['api'], base: 'default' }]),
    ).toThrow(/cycle/i);
    expect(() => validatePlan([{ ...draft, after: ['other'] }])).toThrow(
      /base/i,
    );
    expect(() =>
      validatePlan([{ ...draft, after: ['other'], base: 'default' }]),
    ).toThrow(/unknown dependency/i);
    expect(
      validatePlan([
        draft,
        { ...draft, entryKey: 'ui', scope: ['apps/api/test'] },
      ]),
    ).toHaveLength(1);
    const source = { taskId: 2, delegatedBySessionId: 3 };
    expect(reportRoute(source, 2, 5)).toBe(3);
    expect(reportRoute(source, 1, 5)).toBe(5);
    expect(reportRoute(source, 1, null)).toBe(3);
    expect(h.board.list({ limit: 1 }).items[0].caption).toBe(
      'Planning the work',
    );
    expect(() => h.board.list({ cursor: '01' })).toThrow();
  });
});
