import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { readLeadMessagePage } from '@elevenex/shared';
import * as schema from '../database/schema/index.js';
import type { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import type {
  AgentHistoryOptions,
  AgentPromptOptions,
  AgentTranscriptItem,
} from '../agent-runtime/agent-runtime.types.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import type { SessionsService } from '../sessions/sessions.service.js';
import type { TasksService } from '../tasks/tasks.service.js';
import type { TaskGitService } from '../tasks/task-git.service.js';
import { SessionCompletionOutbox } from '../sessions/session-completion-outbox.js';
import type { SideDelivery } from './side-delivery.service.js';
import { OrchestratorBoard } from './board.service.js';
import { MessageStoreService } from './message-store.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorPlan } from './plan.service.js';
import { OrchestratorLaunches } from './launch.service.js';
import { OrchestratorActivity } from './activity.service.js';
import { OrchestratorHealth } from './health.service.js';
import type { OrchestratorAgentActions } from './agent-actions.service.js';
import { LeadPublications } from './lead-publications.service.js';
import { LeadParallelService } from './lead-parallel.service.js';
import { LeadDispatchService } from './lead-dispatch.service.js';
import { coordinatorFor } from './parallel-identity.js';
import { bindOrchestratorTurn, latestLeadTurn } from './chat-records.js';
import { enqueue } from './orchestrator-events.js';
import { recordReportedUsage } from './usage.js';
import { hostAvailable } from './host-availability.js';

type Call = {
  sessionId: number;
  prompt: string;
  id: string;
  options: AgentPromptOptions;
  finish: (text: string, id?: string) => void;
};
const draft = {
  title: 'Independent check',
  brief: 'Check a separate feature',
  doneWhen: 'Verified',
  reportSpec: 'Checks',
  scope: ['src/other'],
};
function setup() {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });
  const project = db
    .insert(schema.projects)
    .values({ name: 'Test' })
    .returning()
    .get();
  const repo = db
    .insert(schema.repos)
    .values({ name: 'Test', projectId: project.id, path: 'repo' })
    .returning()
    .get();
  const host = db
    .insert(schema.workspaces)
    .values({
      name: 'Lead',
      repoId: repo.id,
      path: 'lead',
      role: 'lead_checkout',
      checkoutMode: 'directory',
    })
    .returning()
    .get();
  const primary = db
    .insert(schema.sessions)
    .values({
      repoId: repo.id,
      workspaceId: host.id,
      status: 'active',
      activeAgentProvider: 'codex',
      worktreePath: 'lead',
      branchName: '',
      agentSelection: {
        provider: 'codex',
        model: 'selected',
        fastMode: true,
        reasoningEffort: 'high',
      },
      codexSessionId: 'original-native',
    })
    .returning()
    .get();
  const lead = db
    .insert(schema.orchestrators)
    .values({
      requestId: 'new',
      fingerprint: 'key',
      goal: 'One goal',
      title: 'Lead',
      projectId: project.id,
      repoId: repo.id,
      checkoutWorkspaceId: host.id,
      sessionId: primary.id,
      autonomy: 'auto',
      taskPreset: { provider: 'codex' },
      leadAgent: { provider: 'codex', model: 'before-change' },
    })
    .returning()
    .get();
  const navigation = new NavigationEventsService();
  const board = new OrchestratorBoard(db),
    messages = new MessageStoreService(db),
    decisions = new OrchestratorDecisions(board, navigation);
  const plan = new OrchestratorPlan(board, decisions, navigation);
  const calls: Call[] = [];
  const active = new Set<number>();
  const histories = new Map<number, AgentTranscriptItem[]>();
  const runtime = Object.assign(new EventEmitter(), {
    info: { id: 'codex', capabilities: { nonInterruptingSteering: true } },
    getRuntimeState: jest.fn((id: number) => {
      const phase = active.has(id) ? 'running' : 'idle';
      return Promise.resolve({
        sessionId: id,
        sessionState: phase,
        runPhase: phase,
      });
    }),
    getHistory: jest.fn((id: number, options?: AgentHistoryOptions) => {
      options?.signal?.throwIfAborted();
      return Promise.resolve(histories.get(id) ?? []);
    }),
    submitPrompt: jest.fn(
      (
        id: number,
        prompt: string,
        _title: unknown,
        _images: unknown,
        options: AgentPromptOptions,
      ) => {
        options.beforeDispatch?.('running');
        const native = 'p' + (calls.length + 1);
        const item = {
          id: native,
          kind: 'user',
          content: prompt,
          timestamp: new Date().toISOString(),
        } as const;
        active.add(id);
        options.onAccepted?.('running');
        histories.set(id, [item]);
        if (id === primary.id) bindOrchestratorTurn(db, id, native, prompt);
        runtime.emit('event', {
          type: 'message_start',
          payload: { sessionId: id, item },
        });
        let release!: () => void;
        const completion = new Promise<void>((resolve) => {
          release = resolve;
        });
        calls.push({
          sessionId: id,
          prompt,
          id: native,
          options,
          finish: (text, receipt = native) => {
            active.delete(id);
            options.onTurnFinal?.(receipt, text);
            release();
          },
        });
        return options.waitForCompletion === false
          ? Promise.resolve()
          : completion;
      },
    ),
  });
  const sessions = Object.assign(new EventEmitter(), {
    assertSessionWorkspaceLinked: () => Promise.resolve(),
    delegationHandoffs: { outbox: { ready: () => [] } },
    start: jest.fn((id: number) => {
      db.update(schema.sessions)
        .set({ status: 'active' })
        .where(eq(schema.sessions.id, id))
        .run();
      return Promise.resolve({ success: true });
    }),
    delete: jest.fn((id: number) => {
      db.delete(schema.sessions).where(eq(schema.sessions.id, id)).run();
      return Promise.resolve();
    }),
  });
  // Only the provider transport and session lifecycle are simulated. The scheduler,
  // durable claims, authority, plan and publication run against migrated SQLite.
  const registry = {
    getProvider: () => runtime,
    listProviders: () => [runtime.info],
  } as unknown as AgentRuntimeRegistryService;
  const lifecycle = sessions as unknown as SessionsService;
  const saved = jest.fn(
    (): Promise<AgentTranscriptItem[]> => Promise.resolve([]),
  );
  const parallel = new LeadParallelService(
    board,
    messages,
    lifecycle,
    registry,
    navigation,
    decisions,
    { getHistory: saved },
  );
  const dispatch = new LeadDispatchService(
    board,
    messages,
    new LeadPublications(board, messages, navigation),
    {
      available: () => true,
      recover: () => {},
      cancel: () => {},
    } as unknown as SideDelivery,
    registry,
    lifecycle,
    navigation,
    parallel,
  );
  const send = (text: string, rootId?: number, automatic = true) =>
    dispatch.send(
      {
        leadId: lead.id,
        text,
        requestId: text.slice(0, 64),
        rootId,
      },
      automatic,
    );
  const page = (rootId?: number) =>
    readLeadMessagePage(dispatch.page({ leadId: lead.id, rootId }));
  const current = (id: number) =>
    db
      .select()
      .from(schema.leadParallelRequests)
      .where(eq(schema.leadParallelRequests.messageId, id))
      .get();
  const setupWorker = (key: string) => {
    const task = db
      .insert(schema.workspaces)
      .values({
        repoId: repo.id,
        path: 'work',
        name: 'Work',
        ownerOrchestratorId: lead.id,
        ownershipVersion: 1,
      })
      .returning()
      .get();
    const worker = db
      .insert(schema.sessions)
      .values({
        repoId: repo.id,
        workspaceId: task.id,
        status: 'active',
        branchName: 'branch',
        worktreePath: 'work',
      })
      .returning()
      .get();
    const entry = db
      .update(schema.orchestratorPlanEntries)
      .set({ stage: 'working', taskId: task.id, agentSessionId: worker.id })
      .where(eq(schema.orchestratorPlanEntries.entryKey, key))
      .returning()
      .get();
    const complete = () => {
      db.update(schema.orchestratorPlanEntries)
        .set({ stage: 'reported' })
        .where(eq(schema.orchestratorPlanEntries.id, entry.id))
        .run();
      enqueue(db, lead, {
        kind: 'completed',
        sessionId: worker.id,
        entryId: entry.id,
        ownershipVersion: 1,
        key: 'worker-result',
        summary: 'Work ready',
        report: 'One check passed',
      });
      navigation.orchestratorChanged(lead.id);
    };
    return { task, entry, worker, complete };
  };
  return {
    sqlite,
    db,
    lead,
    primary,
    navigation,
    board,
    parallel,
    dispatch,
    registry,
    lifecycle,
    plan,
    messages,
    decisions,
    active,
    histories,
    saved,
    calls,
    runtime,
    sessions,
    send,
    page,
    current,
    setupWorker,
  };
}

describe('parallel Lead coordinator', () => {
  let h: ReturnType<typeof setup>;
  const settle = () => jest.advanceTimersByTimeAsync(60);
  beforeEach(async () => {
    jest.useFakeTimers();
    h = setup();
    await h.parallel.onApplicationBootstrap();
    const recovering = h.dispatch.onApplicationBootstrap();
    await settle();
    await recovering;
  });
  afterEach(() => {
    h.dispatch.onModuleDestroy();
    h.parallel.onModuleDestroy();
    h.sqlite.close();
    jest.useRealTimers();
  });

  it('starts a second native session before A finishes and answers B in main exactly once', async () => {
    const a = h.send('Do A');
    await settle();
    expect(h.calls).toHaveLength(1);
    const privatePost = h.messages.send({
      leadId: h.lead.id,
      requestId: 'side',
      text: 'private',
      side: true,
    });
    const b = h.send('Independent B');
    await settle();
    expect(h.send('Independent B').id).toBe(b.id);
    expect(h.calls).toHaveLength(2);
    const run = h.calls[1];
    expect(run.sessionId).not.toBe(h.primary.id);
    expect(h.active).toEqual(new Set([h.primary.id, run.sessionId]));
    expect(run.options.preferSteering).toBeUndefined();
    expect(run.prompt).toContain('Independent B');
    expect(run.prompt).not.toContain(privatePost.text);
    expect(run.prompt).toContain(a.text);
    const session = h.db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.id, run.sessionId))
      .get()!;
    expect(session).toMatchObject({
      workspaceId: h.primary.workspaceId,
      isTemporary: true,
      codexSessionId: '-1',
      agentSelection: h.primary.agentSelection,
    });
    expect(h.db.select().from(schema.workspaces).all()).toHaveLength(1);
    expect(h.page().messages.find((r) => r.id === b.id)).toMatchObject({
      delivery: 'accepted',
      response: { sourceMessageId: b.id },
      progress: { phase: 'active' },
    });
    const queued = h.send('Related C', undefined, false);
    await settle();
    expect(h.calls).toHaveLength(2);
    run.finish('Result B');
    await settle();
    const reply = h.page().messages.at(-1)!;
    expect(reply).toMatchObject({
      text: 'Result B',
      rootId: null,
      response: { sourceMessageId: b.id },
    });
    expect(
      h.page().messages.find((r) => r.id === b.id)?.response?.resultMessageId,
    ).toBe(reply.id);
    expect(reply.response).not.toHaveProperty('resultMessageId');
    expect(h.sessions.delete).toHaveBeenCalledWith(run.sessionId);
    expect(h.messages.get(h.lead.id, a.id)?.delivery).toBe('accepted');
    expect(h.messages.get(h.lead.id, queued.id)?.delivery).toBe('queued');
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
    h.calls[0].finish('Result A');
    h.dispatch.schedule(h.lead.id);
    await settle();
    expect(h.page().messages.at(-1)?.text).toBe('Result A');
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2].sessionId).toBe(h.primary.id);
  });

  it('preserves thread order and schedules an independent thread without an extra Lead or a user steer', async () => {
    const root = h.messages.publish({
      leadId: h.lead.id,
      requestId: 'other',
      text: 'Public topic',
    });
    h.send('A');
    await settle();
    const first = h.send('First', root.id);
    await settle();
    const next = h.send('Second', root.id);
    const progress = h.page(root.id).messages.at(-1)?.progress;
    expect(progress?.phase).toBe('waiting');
    expect(progress?.reason).toContain('previous');
    await settle();
    expect(h.calls).toHaveLength(2);
    h.calls[1].finish('Answer 1');
    await settle();
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2].prompt).toContain('First');
    expect(h.calls[2].prompt).toContain('Answer 1');
    expect(h.calls[2].sessionId).not.toBe(h.calls[1].sessionId);
    h.calls[2].finish('Answer 2');
    await settle();
    expect(
      h
        .page(root.id)
        .messages.filter((r) => r.author === 'lead')
        .map((r) => r.response?.sourceMessageId),
    ).toEqual([first.id, next.id]);
    const replies = h.page(root.id).messages;
    expect(
      replies.find((r) => r.id === first.id)?.response?.resultMessageId,
    ).toBe(
      replies.find(
        (r) => r.author === 'lead' && r.response?.sourceMessageId === first.id,
      )?.id,
    );
  });

  it('routes one new approved task and its exact report back to the coordinator without annotating A', async () => {
    h.db.update(schema.orchestrators).set({ autonomy: 'ask' }).run();
    h.send('A');
    await settle();
    const b = h.send('Separate work');
    await settle();
    const sessionId = h.calls[1].sessionId;
    const proposal = h.plan.startParallel(sessionId, draft);
    expect(h.plan.startParallel(sessionId, draft)).toEqual(proposal);
    expect(() =>
      h.plan.startParallel(sessionId, { ...draft, title: 'Different' }),
    ).toThrow();
    expect(h.board.entries(h.lead.id)).toHaveLength(1);
    expect(latestLeadTurn(h.db, h.primary.id)?.cards).toEqual({});
    expect(h.page().messages.at(-1)?.cards?.leadDecisionIds).toEqual([
      proposal.decisionId,
    ]);
    h.calls[1].finish('Proposed');
    await settle();
    expect(h.calls).toHaveLength(2);
    expect(h.current(b.id)?.phase).toBe('worker');
    expect(coordinatorFor(h.db, sessionId)).toBeUndefined();
    const decision = h.decisions.get(proposal.decisionId!);
    h.decisions.answer({
      decisionId: decision.id,
      expectedVersion: decision.version,
      choice: 'start',
      note: '',
      requestId: 'approve',
      delegated: false,
      remember: false,
    });
    const worker = h.setupWorker(proposal.entryKey);
    worker.complete();
    await settle();
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2].sessionId).toBe(sessionId);
    expect(h.current(b.id)).toMatchObject({
      workerId: worker.worker.id,
      ownerVersion: 1,
      taskId: worker.task.id,
    });
    expect(h.calls[2].prompt).toContain('read_report(eventId=');
    const outbox = new SessionCompletionOutbox(h.db);
    const eventId = h.current(b.id)!.eventId!;
    expect(
      outbox.ready(h.primary.id).some((event) => event.id === eventId),
    ).toBe(false);
    enqueue(h.db, h.lead, {
      kind: 'asked',
      key: 'permission',
      entryId: worker.entry.id,
      sessionId: worker.worker.id,
      ownershipVersion: 1,
      summary: 'Approval required',
    });
    expect(
      outbox.ready(h.primary.id).some((event) => event.kind === 'asked'),
    ).toBe(true);
    expect(() => h.plan.startParallel(sessionId, draft)).toThrow();
    h.calls[2].finish('One check passed');
    await settle();
    expect(
      outbox
        .ready(h.primary.id)
        .some(
          (event) => event.id === eventId || event.kind === 'parallel_result',
        ),
    ).toBe(false);
    expect(
      h.db
        .select()
        .from(schema.sessionCompletionNotices)
        .where(eq(schema.sessionCompletionNotices.id, eventId))
        .get()?.state,
    ).toBe('consumed');
    expect(h.page().messages.at(-1)).toMatchObject({
      text: 'One check passed',
      response: { sourceMessageId: b.id, taskId: worker.task.id },
    });
    expect(h.active.has(h.primary.id)).toBe(true);
  });

  function startWorkerPlatform() {
    const { db, lead, board, decisions, navigation, registry, lifecycle } = h;
    // Let the real launcher create, claim and submit the assignments. Limit
    // the fake platform boundary to workspace allocation and provider I/O.
    const tasks = {
      repo: () => Promise.resolve({ path: 'repo' }),
      create: jest.fn(
        (
          repoId: number,
          request: { name: string; branchName: string },
          _unused: unknown,
          owner: number,
        ) =>
          Promise.resolve(
            db
              .insert(schema.workspaces)
              .values({
                repoId,
                name: request.name,
                path: request.branchName,
                taskBranch: request.branchName,
                ownerOrchestratorId: owner,
                ownershipVersion: 1,
                taskState: 'ready',
                startingCommit: 'base',
              })
              .returning()
              .get(),
          ),
      ),
      openConversation: (workspaceId: number) =>
        Promise.resolve(
          db
            .insert(schema.sessions)
            .values({
              repoId: lead.repoId,
              workspaceId,
              status: 'active',
              activeAgentProvider: 'codex',
              branchName: 'task-' + workspaceId,
              worktreePath: 'task-' + workspaceId,
            })
            .returning()
            .get(),
        ),
    };
    const git = {
      defaultBase: () => Promise.resolve('refs/heads/main'),
      resolve: () => Promise.resolve('head'),
    } as unknown as TaskGitService;
    const launches = new OrchestratorLaunches(
      board,
      tasks as unknown as TasksService,
      git,
      lifecycle,
      registry,
      navigation,
    );
    const actions = {
      deliver: () => Promise.resolve(),
    } as unknown as OrchestratorAgentActions;
    const health = new OrchestratorHealth(
      board,
      decisions,
      actions,
      navigation,
    );
    const activity = new OrchestratorActivity(
      board,
      registry,
      lifecycle,
      actions,
      decisions,
      navigation,
      git,
      health,
    );

    launches.onApplicationBootstrap();
    activity.onApplicationBootstrap();
    const report = async (call: Call, evidence: string) => {
      activity.enrich(call.sessionId, evidence);
      call.finish(evidence);
      db.update(schema.sessions)
        .set({ lastCompletionAt: new Date().toISOString() })
        .where(eq(schema.sessions.id, call.sessionId))
        .run();
      h.sessions.emit('session-completion-changed', {
        sessionId: call.sessionId,
      });
      await jest.advanceTimersByTimeAsync(200);
    };

    return {
      tasks,
      report,
      dispose: () => {
        activity.onModuleDestroy();
        health.onModuleDestroy();
        launches.onModuleDestroy();
      },
    };
  }

  function limitMachine(slots: number) {
    h.db
      .insert(schema.appSettings)
      .values({ id: 1, leadsMaxRunningAgents: slots })
      .onConflictDoUpdate({
        target: schema.appSettings.id,
        set: { leadsMaxRunningAgents: slots },
      })
      .run();
  }

  it.each([1, 2, 3])(
    'hands off every occupied slot at limit %i before admitting newer messages',
    async (limit) => {
      limitMachine(limit);
      h.db.update(schema.orchestrators).set({ taskLimit: limit }).run();
      const main = h.send('Running');
      await settle();
      const platform = startWorkerPlatform();
      try {
        const sources = Array.from({ length: limit }, (_, i) =>
          h.send('Source ' + i),
        );
        await settle();
        const runs = h.calls.slice(1);
        expect(runs).toHaveLength(limit);
        const jobs = runs.map((run, i) =>
          h.plan.startParallel(run.sessionId, {
            ...draft,
            title: 'Assignment ' + i,
            scope: ['src/' + i],
          }),
        );
        // The worker is approved but cannot start until its coordinator yields.
        await settle();
        expect(platform.tasks.create).not.toHaveBeenCalled();
        const blocked = h.send('Related', main.id);
        const next = h.send('Next eligible');
        const later = h.send('Later');
        await settle();
        for (const run of runs) run.finish('Handed off');
        await jest.advanceTimersByTimeAsync(200);
        expect(platform.tasks.create).toHaveBeenCalledTimes(limit);
        expect(h.current(next.id)?.state).toBe('waiting');
        const entries = h.board.entries(h.lead.id);
        for (const job of jobs.slice().reverse()) {
          const entry = entries.find((item) => item.entryKey === job.entryKey)!;
          expect(entry.stage).toBe('working');
          const worker = h.calls.find(
            (call) => call.sessionId === entry.agentSessionId,
          )!;
          await platform.report(worker, 'Verified ' + entry.title);
        }
        const resumed = h.calls.slice(1 + 2 * limit);
        expect(resumed).toHaveLength(limit);
        expect(h.current(next.id)?.state).toBe('waiting');
        for (const [index, run] of runs.entries()) {
          const answer = resumed.find(
            (call) => call.sessionId === run.sessionId,
          )!;
          expect(answer.prompt).toContain('Verified Assignment ' + index);
          answer.finish('Answer ' + index);
        }
        await settle();
        expect(sources.map((source) => h.current(source.id)?.state)).toEqual(
          Array.from({ length: limit }, () => 'completed'),
        );
        expect(h.current(blocked.id)?.state).toBe('waiting');
        expect(h.current(next.id)?.state).toBe('working');
        if (limit === 1) expect(h.current(later.id)?.state).toBe('waiting');
        expect(h.runtime.getHistory).not.toHaveBeenCalled();
        h.dispatch.close(h.lead.id);
        await settle();
        expect(
          h.db
            .select()
            .from(schema.sessions)
            .all()
            .filter((session) => session.isTemporary),
        ).toHaveLength(0);
      } finally {
        platform.dispose();
      }
    },
  );

  function otherLead(key: string) {
    const db = h.db,
      repoId = h.lead.repoId;
    const host = db
      .insert(schema.workspaces)
      .values({
        name: key,
        path: key,
        repoId,
        role: 'lead_checkout',
        checkoutMode: 'directory',
      })
      .returning()
      .get();
    const primary = db
      .insert(schema.sessions)
      .values({
        repoId,
        workspaceId: host.id,
        status: 'active',
        activeAgentProvider: 'codex',
        worktreePath: key,
        branchName: '',
        agentSelection: { provider: 'codex', model: 'other' },
        codexSessionId: key,
      })
      .returning()
      .get();
    const lead = db
      .insert(schema.orchestrators)
      .values({
        requestId: key,
        fingerprint: key,
        goal: 'Goal ' + key,
        title: key,
        thinking: true,
        taskLimit: 1,
        projectId: h.lead.projectId,
        repoId,
        checkoutWorkspaceId: host.id,
        sessionId: primary.id,
        autonomy: 'auto',
        taskPreset: { provider: 'codex' },
        leadAgent: { provider: 'codex' },
      })
      .returning()
      .get();
    h.active.add(primary.id);
    return {
      lead,
      send: (text: string) =>
        h.dispatch.send({ leadId: lead.id, text, requestId: text }, true),
    };
  }

  it.each(['approval', 'paused', 'local limit'])(
    'does not hold another Lead behind a worker waiting for %s',
    async (reason) => {
      limitMachine(2);
      h.db
        .update(schema.orchestrators)
        .set({ taskLimit: 1, autonomy: reason === 'approval' ? 'ask' : 'auto' })
        .run();
      h.send('A');
      const request = h.send('Needs work');
      await settle();
      const run = h.calls.find(
        (call) => call.sessionId === h.current(request.id)?.sessionId,
      )!;
      const job = h.plan.startParallel(run.sessionId, draft);
      run.finish('Handed off');
      await settle();
      if (reason === 'paused')
        h.db.update(schema.orchestrators).set({ state: 'paused' }).run();
      if (reason === 'local limit') {
        const current = h.db
          .select()
          .from(schema.orchestratorPlanEntries)
          .where(eq(schema.orchestratorPlanEntries.entryKey, job.entryKey))
          .get()!;
        h.db
          .insert(schema.orchestratorPlanEntries)
          .values({
            orchestratorId: h.lead.id,
            entryKey: 'other',
            title: 'Current work',
            position: current.position + 1,
            stage: 'working',
            brief: 'Owned',
            doneWhen: 'Done',
            reportSpec: 'Evidence',
            scope: [],
            base: 'default',
            after: [],
          })
          .run();
      }
      const other = otherLead('Elsewhere');
      const eligible = other.send('Use available capacity');
      await settle();
      expect(h.current(eligible.id)?.state).toBe('working');
      expect(
        h.board
          .entries(h.lead.id)
          .find((entry) => entry.entryKey === job.entryKey)?.stage,
      ).toBe('queued');
    },
  );

  it.each(['stop', 'restart'])(
    'releases the only machine slot to another Lead after %s',
    async (action) => {
      limitMachine(1);
      h.send('A');
      const job = h.send('Occupy');
      await settle();
      const run = h.calls.find((c) => c.prompt.endsWith('Occupy'))!;
      const second = otherLead('Elsewhere');
      const next = second.send('Waiting elsewhere');
      await settle();
      expect(h.current(job.id)?.state).toBe('working');
      expect(h.current(next.id)?.state).toBe('waiting');
      let replacement: LeadParallelService | undefined;
      try {
        if (action === 'stop') h.dispatch.interrupted(h.lead.id, h.primary.id);
        else {
          h.parallel.onModuleDestroy();
          await settle();
          h.histories.get(run.sessionId)!.push({
            id: 'answer',
            kind: 'assistant',
            content: 'Recovered',
            assistantPhase: 'final',
            timestamp: new Date().toISOString(),
          });
          replacement = new LeadParallelService(
            h.board,
            h.messages,
            h.lifecycle,
            h.registry,
            h.navigation,
            h.decisions,
          );
          const boot = replacement.onApplicationBootstrap();
          await settle();
          await boot;
        }
        await jest.advanceTimersByTimeAsync(150);
        expect(h.current(next.id)?.state).toBe('working');
        expect(h.current(job.id)?.state).toBe(
          action === 'stop' ? 'failed' : 'completed',
        );
        expect(
          h.calls.filter((c) => c.prompt.endsWith('Waiting elsewhere')),
        ).toHaveLength(1);
        const other = h.calls.find((c) =>
          c.prompt.endsWith('Waiting elsewhere'),
        )!;
        expect(other.sessionId).not.toBe(run.sessionId);
        expect(other.prompt).not.toContain('Occupy');
        other.finish('All done');
        await settle();
        expect(h.current(next.id)?.state).toBe('completed');
        expect(
          h.db
            .select()
            .from(schema.sessions)
            .all()
            .filter((s) => s.isTemporary),
        ).toHaveLength(0);
      } finally {
        replacement?.onModuleDestroy();
      }
    },
  );

  it('launches two approved assignments and routes reverse-order reports while the original host is still running', async () => {
    const { db, lead, board, decisions } = h;
    db.update(schema.orchestrators)
      .set({ autonomy: 'ask', taskLimit: 2 })
      .run();
    const root = h.messages.publish({
      leadId: lead.id,
      text: 'Prior topic',
      requestId: 'topic',
    });
    h.send('A');
    await settle();
    const b = h.send('Do B');
    const c = h.send('Do C', root.id);
    await settle();
    const runB = h.calls.find((call) => call.prompt.endsWith('Do B'))!;
    const runC = h.calls.find((call) => call.prompt.endsWith('Do C'))!;
    const { tasks, report, dispose } = startWorkerPlatform();
    try {
      const askB = h.plan.startParallel(runB.sessionId, {
        ...draft,
        title: 'Assignment B',
      });
      const askC = h.plan.startParallel(runC.sessionId, {
        ...draft,
        title: 'Assignment C',
        scope: ['src/c'],
      });
      runB.finish('Await approval');
      runC.finish('Await approval');
      await settle();
      expect(tasks.create).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(3);
      for (const proposal of [askB, askC]) {
        const approval = decisions.get(proposal.decisionId!);
        decisions.answer({
          decisionId: approval.id,
          expectedVersion: approval.version,
          choice: 'start',
          note: '',
          requestId: 'approve-' + approval.id,
          delegated: false,
          remember: false,
        });
        await settle();
        if (proposal === askB) {
          expect(tasks.create).toHaveBeenCalledTimes(1);
          expect(decisions.get(askC.decisionId!).state).toBe('open');
          expect(h.calls.at(-1)?.prompt).toContain('Assignment B');
        }
      }
      expect(tasks.create).toHaveBeenCalledTimes(2);
      expect(h.calls).toHaveLength(5);
      const worker = (title: string) => {
        const entry = board
          .entries(lead.id)
          .find((item) => item.title === title)!;
        expect(entry.stage).toBe('working');
        const call = h.calls.find(
          (candidate) => candidate.sessionId === entry.agentSessionId,
        )!;
        expect(call.prompt).toContain(title);
        expect(board.binding(call.sessionId)?.lead.id).toBe(lead.id);
        return { entry, call };
      };
      const workB = worker('Assignment B'),
        workC = worker('Assignment C');
      expect(workB.entry.taskId).not.toBe(workC.entry.taskId);
      // The launcher, activity monitor and coordinator are all live. Even
      // after the quiet threshold the workers alone own the next action.
      await jest.advanceTimersByTimeAsync(35 * 60_000);
      expect(h.calls).toHaveLength(5);
      expect(h.current(b.id)?.phase).toBe('worker');
      expect(h.current(c.id)?.phase).toBe('worker');
      expect(h.runtime.getHistory).not.toHaveBeenCalled();
      const evidenceFor = (id: number) =>
        db
          .select()
          .from(schema.sessionCompletionNotices)
          .where(eq(schema.sessionCompletionNotices.id, id))
          .get()!;
      await report(workC.call, 'Evidence C');
      expect(h.calls).toHaveLength(6);
      expect(h.calls[5].sessionId).toBe(runC.sessionId);
      expect(h.calls[5].prompt).toContain('Evidence C');
      expect(h.current(b.id)?.phase).toBe('worker');
      const eventC = h.current(c.id)!.eventId!;
      expect(evidenceFor(eventC).sessionId).toBe(workC.call.sessionId);
      expect(evidenceFor(eventC).replyText).toContain('Evidence C');
      expect(h.calls[5].prompt).toContain(
        'read_report(eventId=' + eventC + ')',
      );
      h.calls[5].finish('Answer C');
      await settle();
      expect(h.page(root.id).messages.at(-1)).toMatchObject({
        text: 'Answer C',
        response: { sourceMessageId: c.id, taskId: workC.entry.taskId },
      });
      await report(workB.call, 'Evidence B');
      expect(h.calls).toHaveLength(7);
      expect(h.calls[6].sessionId).toBe(runB.sessionId);
      expect(h.calls[6].prompt).toContain('Evidence B');
      expect(h.calls[6].prompt).not.toContain('Evidence C');
      const eventB = h.current(b.id)!.eventId!;
      expect(eventB).not.toBe(eventC);
      expect(evidenceFor(eventB).sessionId).toBe(workB.call.sessionId);
      expect(evidenceFor(eventB).replyText).toContain('Evidence B');
      expect(h.calls[6].prompt).toContain(
        'read_report(eventId=' + eventB + ')',
      );
      h.calls[6].finish('Answer B');
      await settle();
      expect(h.page().messages.at(-1)).toMatchObject({
        text: 'Answer B',
        rootId: null,
        response: { sourceMessageId: b.id, taskId: workB.entry.taskId },
      });
      expect(h.active).toEqual(new Set([h.primary.id]));
      expect(h.runtime.getHistory).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it.each([
    ['completed', 'The answer is 42.'],
    ['completed', 'blocked: The sample is missing.'],
    ['failed', 'The task could not run.'],
  ] as const)(
    'resumes once for a current %s event with “%s” and stays silent otherwise',
    async (kind, summary) => {
      h.send('A');
      await settle();
      const b = h.send('Do B');
      await settle();
      const run = h.calls[1];
      const job = h.plan.startParallel(run.sessionId, draft);
      run.finish('Waiting');
      await settle();
      const { entry, worker } = h.setupWorker(job.entryKey);
      const event = {
        sessionId: worker.id,
        entryId: entry.id,
        ownershipVersion: 1,
      };
      for (const type of [
        'quiet',
        'long_command',
        'task_started',
        'asked',
        'agent_message',
      ]) {
        enqueue(h.db, h.lead, {
          ...event,
          kind: type,
          key: type,
          summary: 'Nonterminal notice',
        });
        h.navigation.orchestratorChanged(h.lead.id);
        await settle();
      }
      enqueue(h.db, h.lead, {
        ...event,
        ownershipVersion: 0,
        key: 'former-owner',
        kind,
        summary: 'Wrong version',
      });
      enqueue(
        h.db,
        { id: h.lead.id, sessionId: run.sessionId },
        {
          ...event,
          key: 'not-for-this-host',
          kind,
          summary: 'Other recipient',
        },
      );
      enqueue(h.db, h.lead, {
        ...event,
        key: 'previous',
        kind,
        summary: 'Already processed',
      });
      h.db
        .update(schema.sessionCompletionNotices)
        .set({ state: 'consumed' })
        .where(eq(schema.sessionCompletionNotices.payload, 'Already processed'))
        .run();
      h.navigation.orchestratorChanged(h.lead.id);
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      const outbox = new SessionCompletionOutbox(h.db);
      expect(outbox.ready(h.primary.id).map((item) => item.kind)).toEqual(
        expect.arrayContaining(['asked', 'agent_message']),
      );
      expect(h.calls).toHaveLength(2);
      expect(h.current(b.id)?.phase).toBe('worker');
      expect(
        h.page().messages.filter((row) => row.author === 'lead'),
      ).toHaveLength(0);
      const outcome = { ...event, kind, summary, key: 'report' };
      enqueue(h.db, h.lead, outcome);
      h.navigation.orchestratorChanged(h.lead.id);
      await settle();
      expect(h.calls).toHaveLength(3);
      expect(h.calls[2].sessionId).toBe(run.sessionId);
      expect(h.calls[2].prompt).toContain(summary);
      expect(h.calls[2].prompt).not.toContain('Wrong version');
      expect(h.calls[2].prompt).not.toContain('Nonterminal notice');
      enqueue(h.db, h.lead, outcome);
      h.navigation.orchestratorChanged(h.lead.id);
      await settle();
      expect(h.calls).toHaveLength(3);
      h.calls[2].finish('Answer to B');
      await settle();
      h.navigation.orchestratorChanged(h.lead.id);
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(h.calls).toHaveLength(3);
      expect(h.page().messages.at(-1)).toMatchObject({
        text: 'Answer to B',
        response: { sourceMessageId: b.id },
      });
      expect(h.runtime.getHistory).not.toHaveBeenCalled();
    },
  );

  it('recovers a dormant assignment without replaying the initial turn or checking history', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const run = h.calls[1];
    const job = h.plan.startParallel(run.sessionId, draft);
    run.finish('Handed off');
    await settle();
    const worker = h.setupWorker(job.entryKey);
    h.parallel.onModuleDestroy();
    const replacement = new LeadParallelService(
      h.board,
      h.messages,
      h.lifecycle,
      h.registry,
      h.navigation,
      h.decisions,
    );
    try {
      const boot = replacement.onApplicationBootstrap();
      await settle();
      await boot;
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(h.calls).toHaveLength(2);
      expect(h.current(b.id)?.phase).toBe('worker');
      worker.complete();
      await settle();
      expect(h.calls).toHaveLength(3);
      expect(h.calls[2].sessionId).toBe(run.sessionId);
      expect(h.calls[2].prompt).toContain('Work ready');
      h.calls[2].finish('Recovered work');
      await settle();
      expect(h.page().messages.at(-1)?.text).toBe('Recovered work');
      expect(h.runtime.getHistory).not.toHaveBeenCalled();
    } finally {
      replacement.onModuleDestroy();
    }
  });

  it('revokes an old host grant before a late final can publish or start another task', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const run = h.calls[1];
    const replacement = h.db
      .insert(schema.sessions)
      .values({
        repoId: h.lead.repoId,
        workspaceId: h.primary.workspaceId,
        status: 'active',
        activeAgentProvider: 'codex',
        branchName: '',
        worktreePath: 'lead',
        codexSessionId: 'new-host',
      })
      .returning()
      .get();
    h.db
      .update(schema.orchestrators)
      .set({ sessionId: replacement.id })
      .where(eq(schema.orchestrators.id, h.lead.id))
      .run();
    expect(coordinatorFor(h.db, run.sessionId)).toBeUndefined();
    expect(() => h.plan.startParallel(run.sessionId, draft)).toThrow();
    run.finish('From the previous host');
    h.navigation.orchestratorChanged(h.lead.id);
    await settle();
    expect(h.current(b.id)?.state).toBe('failed');
    expect(
      h.page().messages.some((row) => row.text === 'From the previous host'),
    ).toBe(false);
    expect(h.board.entries(h.lead.id)).toHaveLength(0);
    expect(h.sessions.delete).toHaveBeenCalledWith(run.sessionId);
    expect(h.sessions.delete).not.toHaveBeenCalledWith(replacement.id);
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
  });

  it('does not publish an outcome when its wake was consumed during the turn', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const job = h.plan.startParallel(h.calls[1].sessionId, draft);
    h.calls[1].finish('Handed off');
    await settle();
    h.setupWorker(job.entryKey).complete();
    await settle();
    const notice = h.current(b.id)!.eventId!;
    h.db
      .update(schema.sessionCompletionNotices)
      .set({ state: 'consumed' })
      .where(eq(schema.sessionCompletionNotices.id, notice))
      .run();
    h.calls[2].finish('Obsolete report');
    await settle();
    expect(h.current(b.id)?.state).toBe('failed');
    expect(
      h.page().messages.some((row) => row.text === 'Obsolete report'),
    ).toBe(false);
    expect(h.calls).toHaveLength(3);
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
  });

  it('rejects stale worker ownership before publishing an outcome', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const job = h.plan.startParallel(h.calls[1].sessionId, draft);
    h.calls[1].finish('Waiting');
    await settle();
    const worker = h.setupWorker(job.entryKey);
    worker.complete();
    await settle();
    h.db
      .update(schema.workspaces)
      .set({ ownerOrchestratorId: null, ownershipVersion: 2 })
      .where(eq(schema.workspaces.id, worker.task.id))
      .run();
    h.calls[2].finish('Obsolete');
    await settle();
    expect(h.messages.get(h.lead.id, b.id)?.delivery).toBe('failed');
    expect(
      h
        .page()
        .messages.filter(
          (r) => r.author === 'lead' && r.response?.sourceMessageId === b.id,
        ),
    ).toHaveLength(0);
  });

  it('releases the worker report to the Lead if the coordinator cannot deliver its reply', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const job = h.plan.startParallel(h.calls[1].sessionId, draft);
    h.calls[1].finish('Proposed');
    await settle();
    const worker = h.setupWorker(job.entryKey);
    worker.complete();
    await settle();
    const outbox = new SessionCompletionOutbox(h.db);
    const eventId = h.current(b.id)!.eventId!;
    h.calls[0].finish('Result A');
    h.dispatch.schedule(h.lead.id);
    await settle();
    expect(outbox.claim(h.primary.id, [eventId], 'codex')).toHaveLength(0);
    h.parallel.cancel(h.lead.id, 'stop');
    await settle();
    expect(outbox.ready(h.primary.id).map((event) => event.id)).toContain(
      eventId,
    );
    expect(outbox.claim(h.primary.id, [eventId], 'codex')).toEqual([eventId]);
  });

  it('reconciles an accepted receipt on restart without reissuing a provider prompt', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const run = h.calls[1];
    h.parallel.onModuleDestroy();
    await settle();
    h.histories.get(run.sessionId)!.push({
      id: 'answer',
      kind: 'assistant',
      content: 'Recovered B',
      assistantPhase: 'final',
      timestamp: new Date().toISOString(),
    });
    const replacement = new LeadParallelService(
      h.board,
      h.messages,
      h.lifecycle,
      h.registry,
      h.navigation,
      h.decisions,
    );
    try {
      const recovering = replacement.onApplicationBootstrap();
      await settle();
      await recovering;
      expect(h.calls).toHaveLength(2);
      expect(h.page().messages.at(-1)?.text).toBe('Recovered B');
      run.finish('Late result');
      await settle();
      expect(
        h
          .page()
          .messages.filter(
            (r) => r.author === 'lead' && r.response?.sourceMessageId === b.id,
          ),
      ).toHaveLength(1);
    } finally {
      replacement.onModuleDestroy();
    }
  });

  it('retires failed startup and rejects late callbacks after Stop', async () => {
    h.send('A');
    await settle();
    h.sessions.start.mockRejectedValueOnce(new Error('Unavailable'));
    const b = h.send('B');
    await settle();
    expect(h.messages.get(h.lead.id, b.id)?.delivery).toBe('failed');
    const c = h.send('C');
    await settle();
    h.parallel.cancel(h.lead.id, 'stop');
    h.calls.at(-1)!.finish('Late');
    await settle();
    expect(h.messages.get(h.lead.id, c.id)?.delivery).toBe('failed');
    expect(
      h
        .page()
        .messages.filter(
          (r) => r.author === 'lead' && r.response?.sourceMessageId === c.id,
        ),
    ).toHaveLength(0);
    expect(h.sessions.delete).toHaveBeenCalledTimes(2);
  });

  it('falls back to normal delivery when idle or the harness is not supported', async () => {
    const first = h.send('Do A');
    await settle();
    expect(h.current(first.id)).toBeUndefined();
    expect(h.calls[0].sessionId).toBe(h.primary.id);
    h.db
      .update(schema.orchestrators)
      .set({ leadAgent: { provider: 'claude' } })
      .run();
    const b = h.send('B');
    await settle();
    expect(h.current(b.id)).toBeUndefined();
    expect(h.calls).toHaveLength(1);
    expect(h.messages.next(h.lead.id)?.id).toBe(b.id);
  });

  it.each(['machine', 'lead'])(
    'runs a burst concurrently within the %s limit and unlocks capacity on completion',
    async (limit) => {
      if (limit === 'machine') limitMachine(3);
      else h.db.update(schema.orchestrators).set({ taskLimit: 3 }).run();
      const a = h.send('A');
      const burst = Array.from({ length: 10 }, (_, i) =>
        h.send('Message ' + i),
      );
      await settle();
      expect(h.calls).toHaveLength(4);
      expect(h.active.size).toBe(4);
      expect(h.page().pendingCount).toBe(11);
      expect(
        h.page().messages.find((r) => r.id === burst[3].id)?.progress?.phase,
      ).toBe('waiting');
      const early = h.calls.find((c) => c.prompt.endsWith('Message 2'))!;
      early.finish('Done first');
      await settle();
      expect(h.calls).toHaveLength(5);
      expect(h.calls[4].prompt).toContain('Message 3');
      expect(h.active.size).toBe(4);
      expect(h.page().messages.at(-1)).toMatchObject({
        text: 'Done first',
        rootId: null,
        response: { sourceMessageId: burst[2].id },
      });
      expect(h.page().messages.find((r) => r.id === a.id)?.delivery).toBe(
        'accepted',
      );
      expect(h.runtime.getHistory).not.toHaveBeenCalled();
      h.dispatch.close(h.lead.id);
      await settle();
      expect(h.page().pendingCount).toBe(0);
      expect(h.calls).toHaveLength(5);
      expect(h.db.select().from(schema.sessions).all()).toHaveLength(1);
    },
  );

  it('waits for the Lead budget and withdraws a stopped request’s unanswered plan', async () => {
    h.db
      .update(schema.orchestrators)
      .set({ autonomy: 'ask', budgetCents: 100 })
      .run();
    h.send('A');
    await settle();
    h.send('B');
    await settle();
    const b = h.calls[1];
    const { decisionId } = h.plan.startParallel(b.sessionId, draft);
    const usage = {
      type: 'turn_usage',
      payload: { sessionId: b.sessionId, eventId: 'b', costUsd: 1, tokens: 10 },
    };
    recordReportedUsage(usage, h.board, h.decisions, h.navigation);
    recordReportedUsage(usage, h.board, h.decisions, h.navigation);
    expect(h.board.row(h.lead.id)).toMatchObject({
      costMicros: 1000000,
      billedTokens: 10,
      state: 'paused',
    });
    expect(coordinatorFor(h.db, b.sessionId)).toBeUndefined();
    h.parallel.cancel(h.lead.id, 'stop');
    await settle();
    expect(h.decisions.get(decisionId!).state).toBe('withdrawn');
    expect(h.board.entries(h.lead.id)[0].stage).toBe('planned');
    expect(h.calls).toHaveLength(2);
  });

  it('never publishes a stale or unrelated answer to a waiting request', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const run = h.calls[1];
    h.histories.set(run.sessionId, [
      {
        kind: 'user',
        id: 'other',
        content: 'Other',
        timestamp: new Date().toISOString(),
      },
      {
        kind: 'assistant',
        id: 'result',
        content: 'Wrong',
        timestamp: new Date().toISOString(),
      },
    ]);
    run.finish('Wrong', 'other');
    await settle();
    expect(h.messages.get(h.lead.id, b.id)?.delivery).toBe('unconfirmed');
    expect(
      h
        .page()
        .messages.filter(
          (r) => r.author === 'lead' && r.response?.sourceMessageId === b.id,
        ),
    ).toHaveLength(0);
    expect(h.calls).toHaveLength(2);
    expect(
      h.messages.get(
        h.lead.id,
        h.page().messages.find((r) => r.text === 'A')!.id,
      )?.delivery,
    ).toBe('accepted');
  });

  it('keeps a single native receipt observer throughout a burst and removes it on close', async () => {
    h.db.update(schema.orchestrators).set({ taskLimit: 12 }).run();
    h.send('A');
    await settle();
    const listeners = h.runtime.listenerCount('event');
    for (let i = 0; i < 12; i++) h.send('Main ' + i);
    await settle();
    expect(h.calls).toHaveLength(13);
    expect(h.runtime.listenerCount('event')).toBe(listeners + 1);
    h.dispatch.close(h.lead.id);
    await settle();
    expect(h.runtime.listenerCount('event')).toBeLessThanOrEqual(listeners);
    expect(h.sessions.delete).toHaveBeenCalledTimes(12);
  });

  it('rejects a stale receipt even if the native final matches the original request', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    h.db
      .update(schema.leadMessages)
      .set({ promptId: 'replacement' })
      .where(eq(schema.leadMessages.id, b.id))
      .run();
    expect(() => h.plan.startParallel(h.calls[1].sessionId, draft)).toThrow();
    h.calls[1].finish('Obsolete');
    await settle();
    expect(h.current(b.id)?.state).toBe('failed');
    expect(h.page().messages.some((row) => row.text === 'Obsolete')).toBe(
      false,
    );
  });

  it('leaves a missing reply unconfirmed without blocking a later explicit follow-up forever', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const next = h.send('A later reply', b.id);
    await settle();
    expect(h.calls).toHaveLength(2);
    h.calls[1].finish('Unrelated', 'not-the-prompt');
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.current(b.id)?.state).toBe('unconfirmed');
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2].prompt.endsWith('A later reply')).toBe(true);
    h.calls[2].finish('Verified');
    await settle();
    expect(h.page(b.id).messages.at(-1)).toMatchObject({
      text: 'Verified',
      response: { sourceMessageId: next.id },
    });
  });

  it('fails a rejected start once, keeps the original host busy and releases ordered follow-ups', async () => {
    const root = h.messages.publish({
      leadId: h.lead.id,
      requestId: 'topic',
      text: 'Topic',
    });
    const primary = h.send('A');
    await settle();
    h.runtime.submitPrompt.mockImplementationOnce(
      (_id, _text, _title, _images, options) => {
        options.beforeDispatch?.('running');
        options.onDispatchRejected?.();
        return Promise.resolve();
      },
    );
    const source = h.send('Rejected', root.id);
    const follow = h.send('Follow-up', root.id);
    const last = h.send('Third', root.id);
    await settle();
    const rejected = h
      .page(root.id)
      .messages.find((row) => row.id === source.id)!;
    expect(rejected.delivery).toBe('failed');
    expect(rejected.error).toContain(
      'Codex rejected the request before starting',
    );
    expect(rejected.error).not.toContain('readOnly.access');
    expect(h.current(source.id)).toMatchObject({
      state: 'failed',
      sessionId: null,
      promptId: null,
    });
    expect(h.current(follow.id)?.state).toBe('working');
    expect(h.current(last.id)?.state).toBe('waiting');
    expect(h.messages.get(h.lead.id, primary.id)?.delivery).toBe('accepted');
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
    expect(h.send('Rejected', root.id).id).toBe(source.id);
    h.calls[1].finish('Second reply');
    await settle();
    expect(h.calls[2].prompt).toContain('Second reply');
    h.calls[2].finish('Third reply');
    await settle();
    expect(
      h
        .page(root.id)
        .messages.filter((row) => row.author === 'lead')
        .map((row) => row.response?.sourceMessageId),
    ).toEqual([follow.id, last.id]);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(4);
    expect(h.sessions.delete).toHaveBeenCalledTimes(3);
  });

  it('keeps completed work accessible when only the report turn is rejected', async () => {
    h.send('A');
    await settle();
    const source = h.send('Do a task');
    await settle();
    const run = h.calls[1];
    const job = h.plan.startParallel(run.sessionId, draft);
    run.finish('Handed off');
    await settle();
    const worker = h.setupWorker(job.entryKey);
    h.runtime.submitPrompt.mockImplementationOnce(
      (_id, _text, _title, _images, options) => {
        options.beforeDispatch?.('running');
        options.onDispatchRejected?.();
        return Promise.reject(new Error('Rejected before dispatch'));
      },
    );
    worker.complete();
    await settle();
    const failed = h.page().messages.find((r) => r.id === source.id)!;
    expect(failed.delivery).toBe('failed');
    expect(failed.error).toContain('Open the task');
    expect(failed.response?.taskId).toBe(worker.task.id);
    expect(h.board.entries(h.lead.id)).toHaveLength(1);
    expect(
      new SessionCompletionOutbox(h.db)
        .ready(h.primary.id)
        .some((event) => event.sessionId === worker.worker.id),
    ).toBe(true);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(3);
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
  });

  it('keeps a failed isolation check actionable and never submits to a less restricted host', async () => {
    h.send('A');
    await settle();
    h.runtime.submitPrompt.mockResolvedValueOnce(undefined);
    const source = h.send('Cannot establish isolation');
    await settle();
    const failed = h.messages.get(h.lead.id, source.id)!;
    expect(failed.delivery).toBe('failed');
    expect(failed.error).toContain(
      'Check the installed Codex version and permissions',
    );
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
    expect(h.sessions.delete).toHaveBeenCalledTimes(1);
  });

  it('keeps a post-write disconnect uncertain without resubmitting to either session', async () => {
    h.send('A');
    await settle();
    h.runtime.submitPrompt.mockImplementationOnce(
      (_id, _text, _title, _images, options) => {
        options.beforeDispatch?.('running');
        return Promise.reject(new Error('turn/start timed out'));
      },
    );
    const source = h.send('Uncertain');
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.messages.get(h.lead.id, source.id)?.delivery).toBe('unconfirmed');
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(3);
    expect(h.send('Uncertain').id).toBe(source.id);
    h.navigation.orchestratorChanged(h.lead.id);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(3);
    expect(h.sessions.delete).toHaveBeenCalledTimes(1);
  });

  it('honors evidence of acceptance over a conflicting rejection notification', async () => {
    h.send('A');
    await settle();
    h.runtime.submitPrompt.mockImplementationOnce(
      (id, text, _title, _images, options) => {
        options.beforeDispatch?.('running');
        options.onAccepted?.('running');
        options.onDispatchRejected?.();
        const timestamp = new Date().toISOString();
        h.histories.set(id, [
          { kind: 'user', id: 'native', content: text, timestamp },
          {
            kind: 'assistant',
            id: 'answer',
            content: 'Saved answer',
            timestamp,
            assistantPhase: 'final',
          },
        ]);
        return Promise.resolve();
      },
    );
    const source = h.send('Check receipt');
    await settle();
    expect(h.page().messages.at(-1)).toMatchObject({
      text: 'Saved answer',
      response: { sourceMessageId: source.id },
    });
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(1);
  });

  it('keeps acceptance on an empty first read and resolves the delayed exact final, without resending', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const run = h.calls[1];
    h.runtime.getHistory.mockResolvedValueOnce([]);
    run.finish('');
    await settle();
    expect(h.page().messages.find((r) => r.id === b.id)).toMatchObject({
      delivery: 'accepted',
      progress: { phase: 'syncing' },
    });
    expect(h.sessions.delete).not.toHaveBeenCalled();
    h.histories.get(run.sessionId)!.push({
      id: 'answer',
      kind: 'assistant',
      content: 'Delayed',
      assistantPhase: 'final',
      timestamp: new Date().toISOString(),
    });
    await jest.advanceTimersByTimeAsync(600);
    expect(h.page().messages.at(-1)).toMatchObject({
      text: 'Delayed',
      response: { sourceMessageId: b.id },
    });
    expect(h.calls).toHaveLength(2);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(2);
    expect(h.sessions.delete).toHaveBeenCalledTimes(1);
  });

  it('keeps long accepted turns event driven and protects progress from duplicate receipts', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const run = h.calls[1];
    h.db
      .update(schema.leadParallelRequests)
      .set({ reason: 'Tests passed' })
      .where(eq(schema.leadParallelRequests.messageId, b.id))
      .run();
    run.options.onAccepted?.('running');
    await jest.advanceTimersByTimeAsync(610000);
    expect(
      h.page().messages.find((r) => r.id === b.id)?.progress,
    ).toMatchObject({ phase: 'active', milestone: 'Tests passed' });
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
    run.finish('Long answer');
    await settle();
    expect(h.current(b.id)?.state).toBe('completed');
  });

  it('releases admission capacity but checks a retired receipt explicitly and only once', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const run = h.calls[1];
    h.db
      .update(schema.sessions)
      .set({ codexSessionId: 'thread-B' })
      .where(eq(schema.sessions.id, run.sessionId))
      .run();
    run.finish('');
    await jest.advanceTimersByTimeAsync(3000);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(3);
    expect(h.current(b.id)).toMatchObject({
      state: 'unconfirmed',
      sessionId: null,
      nativeThreadId: 'thread-B',
    });
    expect(h.page().pendingCount).toBe(1);
    await jest.advanceTimersByTimeAsync(300000);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(3);
    expect(h.saved).not.toHaveBeenCalled();
    h.saved.mockResolvedValueOnce([
      ...h.histories.get(run.sessionId)!,
      {
        id: 'later',
        kind: 'assistant',
        assistantPhase: 'final',
        content: 'Restored',
        timestamp: new Date().toISOString(),
      },
    ]);
    const input = {
      leadId: h.lead.id,
      view: 'main' as const,
      checkMessageId: b.id,
      before: b.id + 1,
      limit: 1,
    };
    const checks = Promise.all([
      h.dispatch.checkDelivery(input),
      h.dispatch.checkDelivery(input),
    ]);
    await jest.advanceTimersByTimeAsync(1600);
    for (const result of await checks)
      expect(result.messages[0].delivery).toBe('completed');
    expect(h.saved).toHaveBeenCalledTimes(1);
    expect(h.saved).toHaveBeenCalledWith('thread-B', expect.any(AbortSignal));
    expect(h.page().messages.at(-1)).toMatchObject({
      text: 'Restored',
      response: { sourceMessageId: b.id },
    });
    expect(h.current(b.id)?.nativeThreadId).toBeNull();
    expect(h.calls).toHaveLength(2);
    expect(h.db.select().from(schema.sessions).all()).toHaveLength(1);
  });

  it('keeps ownership of a slow saved read and never overlaps recovery scans', async () => {
    h.send('A');
    await settle();
    const b = h.send('B');
    await settle();
    const run = h.calls[1];
    let finish!: (history: AgentTranscriptItem[]) => void;
    h.runtime.getHistory.mockReturnValueOnce(
      new Promise<AgentTranscriptItem[]>((resolve) => {
        finish = resolve;
      }),
    );
    run.finish('');
    await jest.advanceTimersByTimeAsync(16_000);
    h.navigation.orchestratorChanged(h.lead.id);
    await settle();
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(1);
    expect(h.current(b.id)?.state).toBe('syncing');
    finish([
      ...h.histories.get(run.sessionId)!,
      {
        id: 'later',
        kind: 'assistant',
        assistantPhase: 'final',
        content: 'Slow final',
        timestamp: new Date().toISOString(),
      },
    ]);
    await settle();
    expect(h.current(b.id)?.state).toBe('completed');
    expect(h.calls).toHaveLength(2);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(1);
  });

  it.each(['stop', 'deadline'])(
    'releases a slow saved history reader on %s',
    async (end) => {
      h.send('A');
      await settle();
      const b = h.send('B');
      await settle();
      h.runtime.getHistory.mockReturnValueOnce(
        new Promise<AgentTranscriptItem[]>(() => {}),
      );
      h.calls[1].finish('');
      await settle();
      const signal = h.runtime.getHistory.mock.calls[0][1]?.signal;
      expect(signal?.aborted).toBe(false);
      if (end === 'stop') h.dispatch.interrupted(h.lead.id, h.primary.id);
      await jest.advanceTimersByTimeAsync(46_000);
      expect(signal?.aborted).toBe(true);
      expect(h.runtime.getHistory).toHaveBeenCalledTimes(1);
      expect(h.current(b.id)?.state).toBe(
        end === 'stop' ? 'failed' : 'unconfirmed',
      );
    },
  );

  it('admission ignores a lifetime of terminal independent receipts, preserving the primary fence', async () => {
    const primary = h.send('Main');
    await settle();
    h.db
      .update(schema.leadMessages)
      .set({ delivery: 'unconfirmed' })
      .where(eq(schema.leadMessages.id, primary.id))
      .run();
    for (let i = 0; i < 100; i++) {
      const request = h.messages.send({
        leadId: h.lead.id,
        requestId: 'old-' + i,
        text: 'Old request',
      });
      h.db
        .insert(schema.leadParallelRequests)
        .values({
          messageId: request.id,
          leadId: h.lead.id,
          rootId: request.id,
          hostSessionId: h.primary.id,
          state: 'unconfirmed',
        })
        .run();
      h.messages.transition(h.lead.id, request.id, ['queued'], 'unconfirmed');
    }
    expect(h.page().pendingCount).toBe(1);
    const additional = h.send('New message', undefined, false);
    expect(additional.delivery).toBe('queued');
    expect(h.page().pendingCount).toBe(2);
    expect(h.messages.pending(h.lead.id).map((row) => row.id)).toEqual([
      primary.id,
      additional.id,
    ]);
  });

  it('binds simultaneously proposed plans and approvals to the right source and conversation', async () => {
    h.db.update(schema.orchestrators).set({ autonomy: 'ask' }).run();
    const root = h.messages.publish({
      leadId: h.lead.id,
      requestId: 'old-root',
      text: 'Question',
    });
    h.send('A');
    const b = h.send('B');
    const c = h.send('C', root.id);
    await settle();
    const proposalB = h.plan.startParallel(
      h.calls.find((x) => x.prompt.endsWith('B'))!.sessionId,
      draft,
    );
    const proposalC = h.plan.startParallel(
      h.calls.find((x) => x.prompt.endsWith('C'))!.sessionId,
      { ...draft, title: 'Other', scope: ['other'] },
    );
    expect(proposalB.decisionId).not.toBe(proposalC.decisionId);
    expect(h.current(b.id)?.decisionId).toBe(proposalB.decisionId);
    expect(h.current(c.id)?.decisionId).toBe(proposalC.decisionId);
    expect(h.page().messages.at(-1)?.cards?.leadDecisionIds).toEqual([
      proposalB.decisionId,
    ]);
    expect(h.page(root.id).messages.at(-1)?.cards?.leadDecisionIds).toEqual([
      proposalC.decisionId,
    ]);
    expect(latestLeadTurn(h.db, h.primary.id)?.cards).toEqual({});
    h.dispatch.close(h.lead.id);
    await settle();
    expect(h.decisions.get(proposalB.decisionId!).state).toBe('withdrawn');
    expect(h.decisions.get(proposalC.decisionId!).state).toBe('withdrawn');
  });

  it('uses the exact main answer in a thread even if other results arrived more recently', async () => {
    h.send('A');
    const root = h.send('B');
    h.send('C');
    await settle();
    const reply = h.send('Follow-up', root.id);
    h.calls.find((c) => c.prompt.endsWith('B'))!.finish('Answer for B');
    h.calls.find((c) => c.prompt.endsWith('C'))!.finish('Other answer');
    await settle();
    const follow = h.calls.find((c) => c.prompt.endsWith('Follow-up'))!;
    expect(follow.prompt).toContain('Answer for B');
    expect(follow.prompt).not.toContain('Other answer');
    follow.finish('Continued');
    await settle();
    expect(h.page(root.id).messages.at(-1)?.response?.sourceMessageId).toBe(
      reply.id,
    );
  });

  it('lets a blocked worker wake the host while a related main note waits for B', async () => {
    h.send('A');
    await settle();
    h.send('B');
    await settle();
    h.send('Wait for B', undefined, false);
    h.calls[0].finish('Result A');
    h.dispatch.schedule(h.lead.id);
    await settle();
    expect(h.calls).toHaveLength(2);
    expect(h.messages.next(h.lead.id)).toBeNull();
    expect(hostAvailable(h.db, h.lead.id, h.primary.id, true)).toBe(true);
    h.calls[1].finish('Result B');
    await settle();
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2].prompt).toContain('Wait for B');
  });

  it('holds a reply on the primary request while a distinct thread can still run', async () => {
    const root = h.messages.publish({
      leadId: h.lead.id,
      text: 'Independent',
      requestId: 'old-root',
    });
    const a = h.send('A');
    await settle();
    h.send('Related', a.id);
    await settle();
    expect(h.calls).toHaveLength(1);
    h.send('Elsewhere', root.id);
    await settle();
    expect(h.calls[1].prompt).toContain('Elsewhere');
    expect(h.calls[1].prompt).not.toContain('Related');
    h.calls[1].finish('Done');
    await settle();
    expect(h.calls).toHaveLength(2);
    h.calls[0].finish('Primary answer');
    await settle();
    expect(h.calls[2].prompt).toContain('Related');
    expect(h.calls[2].prompt).toContain('Primary answer');
    expect(h.calls[2].sessionId).not.toBe(h.primary.id);
  });
});
