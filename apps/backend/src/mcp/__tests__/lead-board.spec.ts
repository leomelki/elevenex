import { eq } from 'drizzle-orm';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import * as schema from '../../database/schema/index.js';
import { setupLeadBoard as setup } from '../../test-setup/lead-board-fixture.js';
import { OrchestratorBoard } from '../../orchestrators/board.service.js';
import { NavigationEventsService } from '../../navigation/navigation-events.service.js';
import { OrchestratorDecisions } from '../../orchestrators/decisions.service.js';
import { OrchestratorPlan } from '../../orchestrators/plan.service.js';
import { OrchestratorActivity } from '../../orchestrators/activity.service.js';
import { OrchestratorsService } from '../../orchestrators/orchestrators.service.js';
import { OrchestratorTaskLifecycle } from '../../orchestrators/task-lifecycle.service.js';
import type { SessionsService } from '../../sessions/sessions.service.js';
import type { AgentRuntimeRegistryService } from '../../agent-runtime/agent-runtime-registry.service.js';
import type { TaskGitService } from '../../tasks/task-git.service.js';
import type { OrchestratorAgentActions } from '../../orchestrators/agent-actions.service.js';
import { ToolRegistryService } from '../tool-registry/tool-registry.service.js';
import { DeltaCursorStore } from '../tool-registry/delta-cursor.store.js';
import { DeepLinkBuilder } from '../deep-link/deep-link.builder.js';
import { AgentHumanChannelService } from '../human-channel/human-channel.js';
import { McpConnectionRegistryService } from '../connection/mcp-connection-registry.service.js';
import type { McpAgentTokenService } from '../identity/mcp-agent-token.service.js';
import type { McpToolServices } from '../tool-registry/mcp-tool-services.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  boardEvents,
  boardWorkers,
} from '../../orchestrators/board-updates.js';
import { parallelToolNames } from '../../orchestrators/parallel-tools.js';
import {
  orchestratorAuthority,
  orchestratorCatalog,
} from '../tool-registry/orchestrator-authority.js';
import type { ToolContext } from '../tool-registry/tool.types.js';

describe('Lead observation boundaries', () => {
  let f: ReturnType<typeof setup>;
  beforeEach(() => {
    f = setup();
  });
  afterEach(() => f.sqlite.close());

  it('delivers reported outcomes and actionable changes without exporting a transcript or replaying reports', async () => {
    jest.useFakeTimers();
    const { db, lead, workerId, notice } = f;
    const nav = new NavigationEventsService();
    const board = new OrchestratorBoard(db);
    const decisions = new OrchestratorDecisions(board, nav);
    const sessions = new EventEmitter() as SessionsService;
    const getHistory = jest.fn(() => Promise.resolve([]));
    const turns = Array.from({ length: 80 }, (_, i) => ({
      user: {
        id: 'u' + i,
        kind: 'user',
        content: 'Review ' + i + 'a'.repeat(250),
      },
      steps: [],
      finalResponse: {
        id: 'a' + i,
        kind: 'assistant',
        content: 'Outcome ' + i + 'b'.repeat(1600),
      },
      changes: null,
    }));
    const buildModel = jest.fn(() =>
      Promise.resolve({
        model: {
          meta: {
            title: 'Checkout',
            sessionId: workerId,
            provider: 'codex',
            branch: 'test',
            exportedAt: '',
          },
          preamble: [],
          turns,
        },
        running: false,
        itemCount: turns.length * 2,
      }),
    );
    const observed = new Map<number, object>();
    const runtime = Object.assign(new EventEmitter(), {
      getHistory,
      getRuntimeState: (id: number) =>
        Promise.resolve({
          sessionState: 'idle',
          runPhase: 'idle',
          ...observed.get(id),
        }),
    });
    const registry = {
      listProviders: () => [{ id: 'codex' }],
      getProvider: () => runtime,
    } as unknown as AgentRuntimeRegistryService;
    const git = {
      resolve: () => Promise.resolve('verified-head'),
    } as unknown as TaskGitService;
    const actions = {
      deliver: jest.fn(),
    } as unknown as OrchestratorAgentActions;
    const unused = undefined as never;
    const activity = new OrchestratorActivity(
      board,
      registry,
      sessions,
      actions,
      decisions,
      nav,
      git,
      unused,
    );
    const lifecycle = new OrchestratorTaskLifecycle(board, unused, git, nav);
    const orchestrators = new OrchestratorsService(
      board,
      decisions,
      unused,
      unused,
      activity,
      unused,
      unused,
      actions,
      unused,
      lifecycle,
      unused,
      unused,
      nav,
      unused,
    );
    const ctx = {
      agentSessionId: lead.sessionId,
      signal: new AbortController().signal,
      deepLink: new DeepLinkBuilder(),
      mcpSessionId: 'live',
      cursors: new DeltaCursorStore(),
      services: {
        orchestrators,
        sessions: {
          findOne: () =>
            Promise.resolve({
              id: workerId,
              activeAgentProvider: 'codex',
              name: 'Checkout',
              branchName: 'test',
              repoId: f.repoId,
            }),
        },
        conversationExport: { buildModel },
        agentRuntime: registry,
      },
    } as unknown as ToolContext;
    const invoke = async (name: string, input: object = {}) => {
      const tool = orchestratorCatalog('lead').find(
        (item) => item.name === name,
      )!;
      const args = z.object(tool.inputShape).parse(input);
      return orchestratorAuthority(tool, args, ctx) ?? tool.handler(args, ctx);
    };
    try {
      db.update(schema.orchestrators)
        .set({ goal: 'Review checkout. '.repeat(400) })
        .run();
      for (let i = 0; i < 20; i++) notice('older-' + i);
      activity.onApplicationBootstrap();
      const initial = await invoke('lead_board');
      const detail = await invoke('lead_board', { entryKey: f.entry.entryKey });
      expect(detail.data).toHaveProperty(
        'conversations.0.assignmentId',
        expect.stringMatching(/^[a-f0-9]{24}$/),
      );
      expect(detail.data).toMatchObject({
        entry: { doneWhen: f.entry.doneWhen },
        conversations: [
          {
            sessionId: workerId,
            assignment: { title: f.entry.title, brief: f.entry.brief },
          },
        ],
      });
      expect(initial.data).toMatchObject({
        newestEventId: 20,
        nextBeforeEventId: 11,
      });
      const refresh = { sessionId: workerId, refresh: true };
      for (let i = 0; i < 5; i++) {
        expect((await invoke('read_session', refresh)).data).toMatchObject({
          statusOnly: true,
          sessionId: workerId,
        });
      }
      activity.enrich(
        workerId,
        'Checkout verified.\nEvidence: focused suite passed.',
      );
      db.update(schema.sessions)
        .set({ lastCompletionAt: new Date().toISOString() })
        .where(eq(schema.sessions.id, workerId))
        .run();
      sessions.emit('session-completion-changed', { sessionId: workerId });
      await jest.advanceTimersByTimeAsync(200);
      notice('needs-input', 'asked', 'Choose a checkout preference.');
      const update = await invoke('lead_board');
      expect(update.data).toMatchObject({
        compact: true,
        newestEventId: 22,
        unprocessedEvents: [
          {
            id: 22,
            kind: 'asked',
            sessionId: workerId,
            summary: 'Choose a checkout preference.',
          },
          { id: 21, kind: 'completed', sessionId: workerId },
        ],
      });
      const repeat = await invoke('lead_board');
      const checkpoint = await invoke('read_session', refresh);
      expect(checkpoint.data).toMatchObject({ statusOnly: true, eventId: 21 });
      expect(JSON.stringify(checkpoint)).toContain('Checkout verified.');
      for (let i = 0; i < 5; i++) {
        const status = await invoke('read_session', refresh);
        expect(status.data).toMatchObject({ statusOnly: true, eventId: 21 });
        expect(status.data).not.toHaveProperty('lastOutcome');
        expect(JSON.stringify(status).length).toBeLessThan(500);
        expect((await invoke('lead_board')).data).toEqual(repeat.data);
      }
      expect(
        (await invoke('read_session', { ...refresh, precision: 'full' })).data,
      ).toMatchObject({ statusOnly: true });
      expect(repeat.data).toMatchObject({
        newestEventId: 22,
        unprocessedEvents: [],
        recentEvents: [],
      });
      expect(JSON.stringify(repeat)).not.toContain('Checkout verified');
      expect(JSON.stringify(repeat).length).toBeLessThan(
        JSON.stringify(initial).length / 4,
      );
      const older = await invoke('lead_board', { beforeEventId: 11 });
      expect(older.data).toMatchObject({ newestEventId: 10 });
      expect((await invoke('lead_board')).data).toEqual(repeat.data);
      expect(
        (await invoke('lead_board', { compact: false })).data,
      ).toHaveProperty('unprocessedEvents.1.id', 21);
      const evidence = await invoke('read_report', { eventId: 21 });
      expect(JSON.stringify(evidence)).toContain('focused suite passed');
      expect(JSON.stringify(evidence)).toContain('verified-head');
      // Another worker's question arriving later must not mask a newly
      // released coordinator result that sorts below it.
      notice('reserved');
      notice('another-ask', 'asked');
      db.insert(schema.leadParallelRequests)
        .values({
          messageId: f.messageId,
          leadId: lead.id,
          rootId: f.messageId,
          hostSessionId: lead.sessionId!,
          sessionId: f.session(f.host.id, true),
          state: 'working',
          phase: 'outcome',
          entryId: f.entry.id,
          taskId: f.task.id,
          workerId,
          ownerVersion: 3,
          eventId: 23,
          promptId: 'parallel',
        })
        .run();
      expect((await invoke('lead_board')).data).toMatchObject({
        unprocessedEvents: [{ id: 24 }],
      });
      await expect(invoke('read_report', { eventId: 23 })).rejects.toThrow();
      db.update(schema.leadParallelRequests).set({ state: 'failed' }).run();
      expect((await invoke('lead_board')).data).toMatchObject({
        unprocessedEvents: [{ id: 23 }],
      });
      const [running, waiting, queued, idle] = Array.from({ length: 4 }, () =>
        f.session(f.task.id),
      );
      observed.set(running, { runPhase: 'running' });
      observed.set(waiting, {
        runPhase: 'waiting',
        pendingPermissionRequest: { requestId: 'access' },
      });
      observed.set(queued, { pendingPrompts: [{ id: 'later' }] });
      for (const sessionId of [running, waiting, queued, idle])
        sessions.emit('session-status-changed', { sessionId });
      await jest.advanceTimersByTimeAsync(200);
      expect((await invoke('lead_board')).data).toMatchObject({
        entries: [
          {
            conversations: 5,
            sessionIdsByState: {
              working: [running],
              waiting: [waiting],
              queued: [queued],
              idle: [idle],
              finished: [workerId],
            },
          },
        ],
        workingSessions: [{ sessionId: running }],
        pendingQuestions: [{ sessionId: waiting }],
      });
      expect(getHistory).not.toHaveBeenCalled();
      expect(buildModel).not.toHaveBeenCalled();
      const source = await invoke('read_session', {
        ...refresh,
        transcript: true,
      });
      expect(source.data).toMatchObject({
        totalTurns: 80,
        firstTurn: 80,
        returnedTurns: 1,
      });
      expect(JSON.stringify(source)).toContain('Outcome 79');
      expect(buildModel).toHaveBeenCalledTimes(1);
      // Absent a structured report, preserve the provider's automatic reply.
      db.update(schema.sessions)
        .set({ lastCompletionAt: new Date().toISOString() })
        .where(eq(schema.sessions.id, workerId))
        .run();
      sessions.emit('session-completion-changed', { sessionId: workerId });
      await jest.advanceTimersByTimeAsync(200);
      expect(getHistory).toHaveBeenCalledTimes(1);
    } finally {
      activity.onModuleDestroy();
      nav.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('shows new outcomes above the oldest backlog and retains older asks independently of event pages', () => {
    const { db, workerId, entry, lead, task, notice } = f;
    const key = 'session:' + workerId + ':question';
    notice('asked:' + key, 'asked', 'Approve the change?');
    db.insert(schema.orchestratorActivity)
      .values({
        orchestratorId: lead.id,
        entryId: entry.id,
        sessionId: workerId,
        ownershipVersion: 3,
        pendingKey: key,
      })
      .run();
    const second = f.session(task.id);
    db.insert(schema.orchestratorActivity)
      .values({
        orchestratorId: lead.id,
        entryId: entry.id,
        sessionId: second,
        ownershipVersion: 3,
      })
      .run();
    for (let i = 1; i <= 21; i++) notice('done-' + i);
    const first = f.read();
    expect(first.unprocessedEvents).toHaveLength(10);
    expect(first.unprocessedEvents[0]).toMatchObject({
      id: 22,
      sessionId: workerId,
      taskId: task.id,
      entryKey: entry.entryKey,
      summary: 'done-21',
    });
    expect(JSON.stringify(first)).not.toContain('Evidence');
    notice('new');
    expect(
      boardEvents(
        db,
        lead.id,
        undefined,
        first.newestEventId,
      ).unprocessedEvents.map((row) => row.summary),
    ).toEqual(['new']);
    db.update(schema.sessionCompletionNotices)
      .set({ state: 'consumed' })
      .where(eq(schema.sessionCompletionNotices.id, 12))
      .run();
    const page = boardEvents(db, lead.id, first.nextBeforeEventId);
    expect(page.recentEvents.map((e) => e.id)).toEqual([12]);
    expect(page.unprocessedEvents.map((e) => e.id)).toEqual([
      11, 10, 9, 8, 7, 6, 5, 4, 3,
    ]);
    const last = boardEvents(db, lead.id, page.nextBeforeEventId);
    expect(last.nextBeforeEventId).toBeUndefined();
    expect(last.unprocessedEvents.map((e) => e.id)).toEqual([2, 1]);
    const status = () => boardWorkers(db, lead.id, (id) => id === second);
    expect(status().workingSessions).toEqual([
      { sessionId: second, entryKey: entry.entryKey },
    ]);
    expect(status().pendingQuestions).toMatchObject([
      {
        key,
        eventId: 1,
        sessionId: workerId,
        taskId: task.id,
        summary: 'Approve the change?',
      },
    ]);
    db.update(schema.workspaces)
      .set({ ownershipVersion: 4 })
      .where(eq(schema.workspaces.id, task.id))
      .run();
    expect(status()).toMatchObject({
      workingSessions: [],
      pendingQuestions: [],
    });
    expect(boardEvents(db, lead.id + 1).unprocessedEvents).toEqual([]);
  });

  it('pages pending questions even when their notices have already been delivered', () => {
    const { db, lead, task, entry } = f;
    const ids = Array.from({ length: 41 }, () => f.session(task.id));
    for (const sessionId of ids) {
      db.insert(schema.orchestratorActivity)
        .values({
          sessionId,
          orchestratorId: lead.id,
          entryId: entry.id,
          ownershipVersion: 3,
          pendingKey: 'session:' + sessionId + ':ask',
        })
        .run();
    }
    const first = boardWorkers(db, lead.id, () => false);
    expect(first.pendingQuestions.map((q) => q.sessionId)).toEqual(
      ids.slice(0, 40),
    );
    const next = boardWorkers(
      db,
      lead.id,
      () => false,
      first.nextAfterQuestionSessionId,
    );
    expect(next.pendingQuestions.map((q) => q.sessionId)).toEqual(
      ids.slice(40),
    );
    expect(next.nextAfterQuestionSessionId).toBeUndefined();
  });

  it('discovers the restricted catalog before acceptance but never delegates without the current receipt and human approval', async () => {
    const { db, lead, messageId, host } = f;
    const sessionId = f.session(host.id, true);
    db.update(schema.orchestratorPlanEntries)
      .set({ entryKey: 'other-task' })
      .run();
    db.update(schema.leadMessages)
      .set({
        delivery: 'dispatching',
        hostSessionId: sessionId,
        promptId: 'claim:reserved',
      })
      .run();
    db.insert(schema.leadParallelRequests)
      .values({
        messageId,
        leadId: lead.id,
        rootId: messageId,
        sessionId,
        hostSessionId: lead.sessionId!,
        state: 'starting',
      })
      .run();
    const nav = new NavigationEventsService();
    const board = new OrchestratorBoard(db);
    const decisions = new OrchestratorDecisions(board, nav);
    const plan = new OrchestratorPlan(board, decisions, nav);
    const findOne = jest.fn(() => Promise.resolve({ surface: 'session' }));
    const services = {
      sessions: { findOne },
      orchestrators: {
        board,
        plan,
        callerRole: (id: number) =>
          id === sessionId || id === lead.sessionId ? 'lead' : 'session',
      },
    } as unknown as McpToolServices;
    const tokens = {
      resolveSessionId: (token: string) =>
        Promise.resolve(token === 'coordinator' ? sessionId : lead.sessionId),
    } as unknown as McpAgentTokenService;
    const registry = new ToolRegistryService(
      services,
      new DeltaCursorStore(),
      new DeepLinkBuilder(),
      new AgentHumanChannelService(),
      tokens,
      new McpConnectionRegistryService(),
      nav,
    );
    const handles = new Map<
      string,
      (args: object, extra: object) => Promise<CallToolResult>
    >();
    const server = {
      registerTool(
        name: string,
        _schema: unknown,
        handler: (args: object, extra: object) => Promise<CallToolResult>,
      ) {
        handles.set(name, handler);
      },
    };
    const draft = {
      title: 'Check checkout',
      brief: 'Verify guest checkout',
      doneWhen: 'Tests pass',
      reportSpec: 'Evidence',
      scope: ['web'],
    };
    const invoke = (token = 'coordinator') =>
      handles.get('start_parallel_task')!(draft, {
        authInfo: { token },
        signal: new AbortController().signal,
      });
    try {
      expect(await registry.catalogRole('primary')).toBe('lead');
      const role = await registry.catalogRole('coordinator');
      expect(role).toBe('parallel');
      registry.registerAll(server as never, undefined, role);
      expect([...handles.keys()]).toEqual([
        'lead_board',
        'set_lead_progress',
        'start_parallel_task',
        'read_report',
      ]);
      expect((await invoke()).isError).toBe(true);
      db.update(schema.leadParallelRequests)
        .set({ state: 'working', promptId: 'claim:reserved' })
        .run();
      db.update(schema.leadMessages).set({ delivery: 'accepted' }).run();
      expect((await invoke()).isError).toBe(true);
      db.update(schema.leadParallelRequests).set({ promptId: 'native' }).run();
      expect((await invoke()).isError).toBe(true);
      db.update(schema.leadMessages).set({ promptId: 'native' }).run();
      expect((await invoke('primary')).isError).toBe(true);
      // The registry can await a permissions check between authorization and execution.
      findOne.mockImplementationOnce(() => {
        db.update(schema.leadMessages).set({ promptId: 'different' }).run();
        return Promise.resolve({ surface: 'session' });
      });
      expect((await invoke()).isError).toBe(true);
      expect(board.entries(lead.id)).toHaveLength(1);
      db.update(schema.leadMessages).set({ promptId: 'native' }).run();
      expect((await invoke()).isError).toBeFalsy();
      expect((await invoke()).isError).toBeFalsy();
      expect(board.entries(lead.id)).toHaveLength(2);
      const request = db.select().from(schema.leadParallelRequests).get()!;
      expect(decisions.get(request.decisionId!)).toMatchObject({
        kind: 'plan',
        state: 'open',
      });
      const assigned = db
        .select()
        .from(schema.orchestratorPlanEntries)
        .where(eq(schema.orchestratorPlanEntries.id, request.entryId!))
        .get();
      expect(assigned).toMatchObject({
        approved: false,
        queueReason: 'needs_approval',
        taskId: null,
      });
      expect(db.select().from(schema.orchestratorGitJobs).all()).toEqual([]);
      expect(
        db
          .select()
          .from(schema.leadMessages)
          .all()
          .filter((m) => m.author === 'lead'),
      ).toMatchObject([
        {
          rootId: null,
          requestId: 'parallel-plan:' + messageId,
          cards: { leadDecisionIds: [request.decisionId] },
        },
      ]);
      db.update(schema.leadParallelRequests).set({ state: 'completed' }).run();
      expect(await registry.catalogRole('coordinator')).toBe('parallel');
      expect((await invoke()).isError).toBe(true);
    } finally {
      nav.onModuleDestroy();
    }
  });

  it('rejects a stale session, changed host, wrong thread, or private source without exposing the board', async () => {
    const { db, lead, messageId, host } = f;
    const sessionId = f.session(host.id, true);
    db.update(schema.leadMessages)
      .set({ hostSessionId: sessionId, promptId: 'native' })
      .run();
    db.insert(schema.leadParallelRequests)
      .values({
        messageId,
        leadId: lead.id,
        rootId: messageId,
        sessionId,
        hostSessionId: lead.sessionId!,
        state: 'working',
        promptId: 'native',
      })
      .run();
    const ctx = {
      agentSessionId: sessionId,
      services: {
        orchestrators: {
          board: new OrchestratorBoard(db),
          callerRole: () => 'lead',
        },
      },
    } as unknown as ToolContext;
    const handles = orchestratorCatalog('parallel');
    const inspect = handles.find((t) => t.name === 'lead_board')!;
    expect((await inspect.handler({}, ctx)).data).toEqual({
      messageId,
      entryKey: 'request-' + messageId,
      phase: 'initial',
    });
    const denied = () => {
      for (const handle of handles)
        expect(() => orchestratorAuthority(handle, {}, ctx)).toThrow();
      expect(() => inspect.handler({}, ctx)).toThrow();
    };
    db.update(schema.leadMessages).set({ side: true }).run();
    denied();
    db.update(schema.leadMessages)
      .set({ side: false, hostSessionId: lead.sessionId })
      .run();
    denied();
    db.update(schema.leadMessages).set({ hostSessionId: sessionId }).run();
    const other = db
      .insert(schema.leadMessages)
      .values({
        leadId: lead.id,
        side: false,
        author: 'user',
        text: 'Another public thread',
        requestId: 'other',
        delivery: 'queued',
      })
      .returning()
      .get();
    db.update(schema.leadParallelRequests).set({ rootId: other.id }).run();
    denied();
    db.update(schema.leadParallelRequests)
      .set({ rootId: messageId, phase: 'worker' })
      .run();
    denied();
    db.update(schema.leadParallelRequests).set({ phase: 'initial' }).run();
    db.update(schema.sessions)
      .set({ status: 'archived' })
      .where(eq(schema.sessions.id, sessionId))
      .run();
    denied();
    db.update(schema.sessions)
      .set({ status: 'active' })
      .where(eq(schema.sessions.id, sessionId))
      .run();
    db.update(schema.orchestrators).set({ sessionId: null }).run();
    denied();
  });

  it('isolates checkpoints across concurrent requests, delegation and resumed reports', async () => {
    const { db, lead, host, entry, workerId, task } = f;
    const routes = schema.leadParallelRequests;
    const callers = [1, 2, 3].map((n) => {
      const sessionId = f.session(host.id, true);
      const promptId = 'native-' + n;
      const messageId = db
        .insert(schema.leadMessages)
        .values({
          leadId: lead.id,
          author: 'user',
          text: 'Verify ' + n,
          requestId: 'verify-' + n,
          side: false,
          hostSessionId: sessionId,
          promptId,
          delivery: 'accepted',
        })
        .returning()
        .get().id;
      db.insert(routes)
        .values({
          messageId,
          rootId: messageId,
          leadId: lead.id,
          sessionId,
          hostSessionId: lead.sessionId!,
          promptId,
          state: 'working',
        })
        .run();
      return { sessionId, messageId };
    });
    const nav = new NavigationEventsService();
    const changed = jest.spyOn(nav, 'orchestratorPreparationChanged');
    const unused = undefined as never;
    const service = new OrchestratorsService(
      new OrchestratorBoard(db),
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      nav,
      unused,
    );
    const tool = orchestratorCatalog('parallel').find(
      (t) => t.name === 'set_lead_progress',
    )!;
    const update = async (
      index: number,
      messageId: number,
      text: string,
      eventId?: number,
    ) => {
      const ctx = {
        agentSessionId: callers[index].sessionId,
        services: { orchestrators: service },
      } as unknown as ToolContext;
      const args = z
        .object(tool.inputShape)
        .parse({ messageId, text, eventId });
      orchestratorAuthority(tool, args, ctx);
      await tool.handler(args, ctx);
    };
    const id = callers[0].messageId;
    try {
      await Promise.all(
        callers.map((c, i) => update(i, c.messageId, 'Verified ' + i)),
      );
      await update(0, id, 'Verified 0');
      expect(changed).toHaveBeenCalledTimes(3);
      await expect(update(1, id, 'Wrong request')).rejects.toThrow();
      await expect(update(0, id, 'Wrong phase', 1)).rejects.toThrow();
      await expect(update(0, id, 'Two\nlines')).rejects.toThrow();
      db.update(routes)
        .set({ entryId: entry.id })
        .where(eq(routes.messageId, id))
        .run();
      await expect(update(0, id, 'Already handed off')).rejects.toThrow();
      db.update(schema.orchestratorPlanEntries)
        .set({ entryKey: 'request-' + id })
        .run();
      f.notice('outcome');
      db.update(routes)
        .set({
          phase: 'outcome',
          eventId: 1,
          workerId,
          taskId: task.id,
          ownerVersion: 3,
          promptId: 'resumed',
        })
        .where(eq(routes.messageId, id))
        .run();
      await expect(update(0, id, 'Wrong receipt', 1)).rejects.toThrow();
      db.update(schema.leadMessages)
        .set({ promptId: 'resumed' })
        .where(eq(schema.leadMessages.id, id))
        .run();
      await expect(update(0, id, 'Late initial update')).rejects.toThrow();
      await expect(update(0, id, 'Wrong report', 2)).rejects.toThrow();
      await update(0, id, 'Tests passed. Checking the diff.', 1);
      db.update(routes)
        .set({ state: 'syncing' })
        .where(eq(routes.messageId, id))
        .run();
      await expect(update(0, id, 'Too late', 1)).rejects.toThrow();
      expect(
        db
          .select()
          .from(routes)
          .orderBy(routes.messageId)
          .all()
          .map((row) => row.reason),
      ).toEqual([
        'Tests passed. Checking the diff.',
        'Verified 1',
        'Verified 2',
      ]);
      expect(changed).toHaveBeenCalledTimes(4);
      expect(db.select().from(schema.leadMessages).all()).toHaveLength(4);
    } finally {
      nav.onModuleDestroy();
    }
  });

  it('binds parallel creation to the caller, never to task, lead or ownership overrides', async () => {
    const { db, host, lead, messageId } = f;
    const sessionId = f.session(host.id, true);
    db.update(schema.leadMessages)
      .set({ hostSessionId: sessionId, promptId: 'native' })
      .run();
    db.insert(schema.leadParallelRequests)
      .values({
        leadId: lead.id,
        messageId,
        rootId: messageId,
        sessionId,
        hostSessionId: lead.sessionId!,
        state: 'working',
        phase: 'initial',
        promptId: 'native',
      })
      .run();
    const startParallel = jest.fn(() => ({ entryKey: f.entry.entryKey }));
    const service = {
      board: new OrchestratorBoard(db),
      callerRole: () => 'lead',
      plan: { startParallel },
    };
    const ctx = {
      agentSessionId: sessionId,
      services: { orchestrators: service },
    } as unknown as ToolContext;
    const start = orchestratorCatalog('parallel').find(
      (t) => t.name === 'start_parallel_task',
    )!;
    const draft = {
      title: 'Verify',
      brief: 'Check the form',
      doneWhen: 'Tests pass',
      reportSpec: 'Results',
      scope: ['web'],
    };
    await start.handler(
      z
        .object(start.inputShape)
        .parse({ ...draft, taskId: 99, leadId: 33, ownershipVersion: 1 }),
      ctx,
    );
    expect(startParallel).toHaveBeenCalledWith(sessionId, draft);
    db.update(schema.leadParallelRequests).set({ state: 'completed' }).run();
    expect(() => start.handler(draft, ctx)).toThrow();
    expect(startParallel).toHaveBeenCalledTimes(1);
    for (const role of ['agent', 'session', 'lead'] as const)
      expect(
        orchestratorCatalog(role).some((item) => item.name === start.name),
      ).toBe(false);
  });

  it('restricts a parallel caller to its bound assignment and report, including cached handles', async () => {
    const { db, host, lead, entry, task, messageId, workerId } = f;
    const sessionId = f.session(host.id, true);
    db.update(schema.leadMessages)
      .set({ hostSessionId: sessionId, promptId: 'prompt' })
      .run();
    f.notice('first');
    f.notice('outcome');
    db.insert(schema.leadParallelRequests)
      .values({
        leadId: lead.id,
        messageId,
        rootId: messageId,
        sessionId,
        hostSessionId: lead.sessionId!,
        state: 'working',
        phase: 'outcome',
        entryId: entry.id,
        taskId: task.id,
        workerId,
        ownerVersion: 3,
        eventId: 2,
        promptId: 'prompt',
      })
      .run();
    const board = new OrchestratorBoard(db);
    const ctx = {
      agentSessionId: sessionId,
      services: { orchestrators: { board, callerRole: () => 'lead' } },
    } as unknown as ToolContext;
    const tools = orchestratorCatalog('parallel');
    expect(tools.map((t) => t.name)).toEqual(parallelToolNames);
    const invoke = async (name: string, args: object = {}) => {
      const tool = tools.find((t) => t.name === name)!;
      orchestratorAuthority(tool, {}, ctx);
      return tool.handler(z.object(tool.inputShape).parse(args), ctx);
    };
    const result = await invoke('lead_board');
    expect(result.data).toMatchObject({
      entryKey: entry.entryKey,
      taskId: task.id,
      eventId: 2,
    });
    expect(JSON.stringify(result)).not.toContain('Private');
    await expect(invoke('read_report', { eventId: 2 })).resolves.toMatchObject({
      data: { report: 'Evidence outcome' },
    });
    await expect(invoke('read_report', { eventId: 1 })).rejects.toThrow();
    const primary = { ...ctx, agentSessionId: lead.sessionId };
    const report = orchestratorCatalog('lead').find(
      (t) => t.name === 'read_report',
    )!;
    expect(f.read().unprocessedEvents.map((e) => e.id)).toEqual([1]);
    expect(() => report.handler({ eventId: 2 }, primary)).toThrow();
    await expect(
      report.handler({ eventId: 1 }, primary),
    ).resolves.toMatchObject({ data: { report: 'Evidence first' } });
    for (const handle of orchestratorCatalog('lead'))
      expect(() => orchestratorAuthority(handle, {}, ctx)).toThrow();
    db.update(schema.workspaces)
      .set({ ownershipVersion: 4 })
      .where(eq(schema.workspaces.id, task.id))
      .run();
    await expect(invoke('read_report', { eventId: 2 })).rejects.toThrow();
    db.update(schema.leadParallelRequests).set({ state: 'completed' }).run();
    expect(f.read().unprocessedEvents.map((e) => e.id)).toEqual([2, 1]);
    for (const handle of tools)
      expect(() => orchestratorAuthority(handle, {}, ctx)).toThrow();
  });
});
