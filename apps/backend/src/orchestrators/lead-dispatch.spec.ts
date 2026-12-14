import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import {
  readLeadMessagePage,
  type LeadMessage,
  type LeadMessagePage,
  type LeadMessagesInput,
  type LeadSendMessageInput,
} from '@elevenex/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  orchestratorAuthority,
  orchestratorCatalog,
} from '../mcp/tool-registry/orchestrator-authority.js';
import type { ToolContext } from '../mcp/tool-registry/tool.types.js';
import * as schema from '../database/schema/index.js';
import type {
  AgentHistoryOptions,
  AgentPromptOptions,
  AgentTranscriptItem,
} from '../agent-runtime/agent-runtime.types.js';
import type { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import { SessionCompletionNoticesService } from '../agent-runtime/session-completion-notices.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { SessionCompletionOutbox } from '../sessions/session-completion-outbox.js';
import type { SessionsService } from '../sessions/sessions.service.js';
import { TaskGitService } from '../tasks/task-git.service.js';
import { OrchestratorActivity } from './activity.service.js';
import type { OrchestratorAgentActions } from './agent-actions.service.js';
import { OrchestratorBoard } from './board.service.js';
import { annotateTurn } from './chat-records.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorHealth } from './health.service.js';
import { OrchestratorsService } from './orchestrators.service.js';
import { OrchestratorsController } from './orchestrators.controller.js';
import { LeadDispatchService } from './lead-dispatch.service.js';
import { LeadPublications } from './lead-publications.service.js';
import { MessageStoreService } from './message-store.service.js';
import { ParallelRouting } from './parallel-routing.js';
import { enqueue } from './orchestrator-events.js';
import { SideDelivery } from './side-delivery.service.js';
import type { SideQuestionService } from './side-question.service.js';

function setup() {
  const sqlite = new Database(':memory:');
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
  const host = db
    .insert(schema.workspaces)
    .values({
      repoId: repo.id,
      name: 'lead',
      path: 'lead',
      role: 'lead_checkout',
      checkoutMode: 'directory',
    })
    .returning()
    .get();
  const session = db
    .insert(schema.sessions)
    .values({
      repoId: repo.id,
      workspaceId: host.id,
      name: 'Lead',
      branchName: '',
      worktreePath: host.path,
      status: 'active',
      activeAgentProvider: 'codex',
    })
    .returning()
    .get();
  const lead = db
    .insert(schema.orchestrators)
    .values({
      projectId: project.id,
      repoId: repo.id,
      sessionId: session.id,
      checkoutWorkspaceId: host.id,
      title: 'Build',
      goal: 'Build it',
      requestId: 'create',
      fingerprint: 'a',
      autonomy: 'ask',
      taskPreset: { provider: 'codex' },
      leadAgent: { provider: 'codex' },
    })
    .returning()
    .get();
  db.insert(schema.orchestratorLaunches)
    .values({
      key: 'lead:' + lead.id,
      fingerprint: 'a',
      kind: 'lead',
      orchestratorId: lead.id,
      repoId: repo.id,
      taskId: host.id,
      sessionId: session.id,
      setup: { name: 'Build', preset: { provider: 'codex' } },
      prompt: lead.goal,
      state: 'accepted',
    })
    .run();
  const navigation = new NavigationEventsService();
  const board = new OrchestratorBoard(db);
  const messages = new MessageStoreService(db);
  const root = messages.seed(lead.id, lead.goal);
  const publications = new LeadPublications(board, messages, navigation);
  const answer = jest.fn(
    (_id: number, message: LeadMessage, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      return Promise.resolve('Isolated: ' + message.text);
    },
  );
  const side = new SideDelivery(
    board,
    messages,
    { available: () => true, answer } as unknown as SideQuestionService,
    navigation,
  );
  const outbox = new SessionCompletionOutbox(db);
  const sessions = Object.assign(new EventEmitter(), {
    delegationHandoffs: {
      outbox,
      prompts: { recover: () => undefined },
      waiting: () => false,
      cancellingSession: () => false,
    },
    findOne: () => Promise.resolve(session),
    assertSessionWorkspaceLinked: () => Promise.resolve(),
  }) as unknown as SessionsService;
  const history: AgentTranscriptItem[] = [];
  let phase = 'idle';
  const runtime = Object.assign(new EventEmitter(), {
    info: { id: 'codex', capabilities: { nonInterruptingSteering: true } },
    pendingTurnRelease: jest.fn<Promise<void> | undefined, [number]>(),
    getHistory: jest.fn<
      Promise<AgentTranscriptItem[]>,
      [number, AgentHistoryOptions?]
    >(() => Promise.resolve(history.slice())),
    getRuntimeState: jest.fn(() =>
      Promise.resolve({
        sessionId: session.id,
        runPhase: phase,
        sessionState: phase,
      }),
    ),
    submitPrompt: jest.fn(
      (
        _id: number,
        prompt: string,
        _title?: string,
        _images?: unknown,
        options?: AgentPromptOptions,
      ) => {
        options?.beforeDispatch?.('running');
        phase = 'running';
        options?.onAccepted?.('running');
        start(prompt);
        return Promise.resolve();
      },
    ),
  });
  const registry = {
    listProviders: () => [runtime.info],
    getProvider: () => runtime,
  } as unknown as AgentRuntimeRegistryService;
  const makeDispatch = (
    parallel?: ConstructorParameters<typeof LeadDispatchService>[7],
  ) =>
    new LeadDispatchService(
      board,
      messages,
      publications,
      side,
      registry,
      sessions,
      navigation,
      parallel,
    );
  const dispatch = makeDispatch();
  const decisions = new OrchestratorDecisions(board, navigation);
  const actions = {
    resolveDecision: jest.fn(),
  } as unknown as OrchestratorAgentActions;
  const unused = {} as never;
  const service = new OrchestratorsService(
    board,
    decisions,
    unused,
    unused,
    unused,
    { answer: jest.fn() } as never,
    unused,
    actions,
    unused,
    unused,
    unused,
    unused,
    navigation,
    dispatch,
  );
  const health = new OrchestratorHealth(board, decisions, actions, navigation);
  const activity = new OrchestratorActivity(
    board,
    registry,
    sessions,
    actions,
    decisions,
    navigation,
    new TaskGitService(),
    health,
    dispatch,
  );
  const notices = new SessionCompletionNoticesService(registry, sessions);
  activity.onApplicationBootstrap();
  notices.onApplicationBootstrap();
  function start(prompt: string) {
    phase = 'running';
    const item: AgentTranscriptItem = {
      kind: 'user',
      content: prompt,
      id: 'u' + history.length,
      timestamp: new Date().toISOString(),
    };
    history.push(item);
    runtime.emit('event', {
      type: 'message_start',
      payload: { sessionId: session.id, item },
    });
  }
  async function complete(text: string) {
    phase = 'idle';
    history.push({
      id: 'a' + history.length,
      kind: 'assistant',
      assistantPhase: 'final',
      content: text,
      timestamp: new Date().toISOString(),
    });
    runtime.emit('event', {
      type: 'complete',
      payload: await runtime.getRuntimeState(),
    });
    await jest.advanceTimersByTimeAsync(250);
  }
  function send(text: string, rootId?: number, side?: boolean) {
    return dispatch.send({
      leadId: lead.id,
      text,
      requestId: text,
      rootId,
      side,
    });
  }
  const main = () => messages.page({ leadId: lead.id }).messages;
  const thread = (rootId: number) =>
    messages.page({ leadId: lead.id, rootId }).messages;
  function close() {
    activity.onModuleDestroy();
    dispatch.onModuleDestroy();
    side.onModuleDestroy();
    health.onModuleDestroy();
    notices.onModuleDestroy();
    navigation.onModuleDestroy();
    sqlite.close();
  }
  start(lead.goal);
  return {
    db,
    controller: new OrchestratorsController(service, registry, unused),
    lead,
    session,
    root,
    board,
    messages,
    publications,
    dispatch,
    makeDispatch,
    service,
    decisions,
    setPhase: (value: string) => {
      phase = value;
    },
    runtime,
    send,
    answer,
    main,
    thread,
    outbox,
    history,
    sessions,
    start,
    complete,
    close,
  };
}

function untilHistoryCancelled(cancelled: () => void) {
  return (_: number, options?: AgentHistoryOptions) =>
    new Promise<AgentTranscriptItem[]>((_, reject) => {
      options!.signal!.addEventListener('abort', () => {
        cancelled();
        reject(new Error('Cancelled'));
      });
    });
}

describe('Lead host and isolated message delivery', () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    h = setup();
  });
  afterEach(() => {
    h.close();
    jest.useRealTimers();
  });

  it('uses the desktop contracts and rejects malformed requests before they reach the host', () => {
    const leadId = h.lead.id;
    expect(h.controller.leadsGet({ input: leadId }).threadedMessages).toBe(
      true,
    );
    const input = { leadId, text: 'Keep going', requestId: 'desktop' };
    const post = h.controller.leadSendMessage({ input });
    expect(h.controller.leadSendMessage({ input }).id).toBe(post.id);
    expect(
      h.controller.leadMessages({ input: { leadId, view: 'main' } }),
    ).toMatchObject({
      pendingCount: 1,
      messages: [
        { text: 'Build it' },
        { text: 'Keep going', delivery: 'queued' },
      ],
    });
    expect(
      h.controller.leadMarkRead({ input: { leadId, throughId: post.id } }),
    ).toEqual({ accepted: true });
    expect(() =>
      h.controller.leadMessages({ input: { leadId, limit: 101 } }),
    ).toThrow();
    expect(() =>
      h.controller.leadSendMessage({ input: { ...input, side: 'yes' } }),
    ).toThrow();
    expect(() =>
      h.controller.leadMarkRead({ input: { leadId, throughId: 0 } }),
    ).toThrow();
    expect(h.runtime.submitPrompt).not.toHaveBeenCalled();
  });

  it('rejects a host whose checkout was archived during provider setup', async () => {
    h.runtime.submitPrompt.mockImplementationOnce(
      (_id, _prompt, _title, _images, options) => {
        h.db
          .update(schema.workspaces)
          .set({ archivedAt: new Date().toISOString() })
          .run();
        options?.beforeDispatch?.();
        options?.onAccepted?.('running');
        return Promise.resolve();
      },
    );
    const queued = h.send('Archive while preparing');
    await h.complete('Ready');
    expect(h.messages.get(h.lead.id, queued.id)?.delivery).toBe('failed');
    expect(h.main().map((m) => m.text)).toEqual([
      'Build it',
      'Archive while preparing',
      'Ready',
    ]);
  });

  it('reserves parallel routing for public messages, preserving legacy FIFO and side isolation', async () => {
    const routing = new ParallelRouting(h.board, h.messages);
    const parallel = {
      send: jest.fn((input: LeadSendMessageInput, automatic: boolean = true) =>
        routing.send(input, automatic),
      ),
      project: jest.fn(
        (id: number, query: LeadMessagesInput, page: LeadMessagePage) =>
          routing.project(id, query, page),
      ),
      recheck: () => false,
      cancel: jest.fn(),
      schedule: jest.fn(),
    };
    const dispatch = h.makeDispatch(parallel);
    const leadId = h.lead.id;
    try {
      await dispatch.onApplicationBootstrap();
      const request = {
        leadId,
        rootId: h.root.id,
        text: 'Reply',
        requestId: 'legacy',
      };
      const old = dispatch.send(request, false);
      const sameThread = dispatch.send({ ...request, requestId: 'modern' });
      const independent = dispatch.send({
        leadId,
        text: 'Run separately',
        requestId: 'independent',
      });
      expect(old.response).toBeUndefined();
      expect(sameThread.progress?.phase).toBe('waiting');
      expect(sameThread.response?.sourceMessageId).toBe(sameThread.id);
      expect(independent.response?.sourceMessageId).toBe(independent.id);
      expect(
        parallel.send.mock.calls.map(([, automatic]) => automatic),
      ).toEqual([false, true, true]);
      const thread = readLeadMessagePage(
        dispatch.page({ leadId, rootId: h.root.id }),
      );
      expect(thread.pendingCount).toBe(3);
      expect(thread.messages[1].response).toEqual(sameThread.response);
      const side = dispatch.send({
        leadId,
        text: 'Private',
        requestId: 'private',
        side: true,
      });
      expect(() =>
        dispatch.send({ ...request, rootId: side.id, side: false }),
      ).toThrow();
      expect(
        dispatch.page({ leadId, rootId: side.id }).root?.response,
      ).toBeUndefined();
      expect(parallel.send).toHaveBeenCalledTimes(3);
      expect(parallel.project).toHaveBeenCalledTimes(1);
      dispatch.interrupted(leadId, h.session.id);
      expect(parallel.cancel).toHaveBeenCalledWith(leadId, 'stop');
      dispatch.close(leadId);
      expect(parallel.cancel).toHaveBeenCalledWith(leadId, 'close');
    } finally {
      dispatch.onModuleDestroy();
    }
    expect(h.sessions.listenerCount('lead-parallel-settled')).toBe(0);
  });

  it('keeps canonical sends fenced behind a prior parallel request and drains on its settlement', async () => {
    await h.complete('Ready');
    h.dispatch.onModuleDestroy();
    const leadId = h.lead.id;
    const worker = h.messages.send({
      leadId,
      text: 'Separate',
      requestId: 'separate',
    });
    h.db
      .insert(schema.leadParallelRequests)
      .values({
        messageId: worker.id,
        leadId,
        rootId: worker.id,
        state: 'working',
        hostSessionId: h.session.id,
      })
      .run();
    h.messages.transition(leadId, worker.id, ['queued'], 'dispatching');
    h.messages.transition(leadId, worker.id, ['dispatching'], 'accepted', {
      hostSessionId: h.session.id,
    });
    const dispatch = h.makeDispatch({
      send: (input) => h.messages.send(input),
      project: (_id, _input, page) => page,
      recheck: () => false,
      cancel: jest.fn(),
      schedule: jest.fn(),
    });
    try {
      await dispatch.onApplicationBootstrap();
      dispatch.send({
        leadId,
        text: 'Next',
        requestId: 'ordinary',
      });
      await jest.advanceTimersByTimeAsync(200);
      expect(h.runtime.submitPrompt).not.toHaveBeenCalled();
      expect(dispatch.page({ leadId }).pendingCount).toBe(2);
      h.db
        .update(schema.leadParallelRequests)
        .set({ state: 'completed' })
        .run();
      h.messages.transition(leadId, worker.id, ['accepted'], 'completed');
      h.sessions.emit('lead-parallel-settled', { leadId });
      await jest.advanceTimersByTimeAsync(200);
      expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
      expect(h.runtime.submitPrompt.mock.calls[0][1]).toContain('Next');
    } finally {
      dispatch.onModuleDestroy();
    }
  });

  it('holds routine wakes for a failed host until a human asks for retry', async () => {
    await h.complete('Ready');
    h.setPhase('error');
    enqueue(h.db, h.lead, {
      kind: 'completed',
      key: 'done',
      summary: 'Completed',
    });
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(200);
    expect(h.runtime.submitPrompt).not.toHaveBeenCalled();
    enqueue(h.db, h.lead, { kind: 'retry', key: 'retry', summary: 'Resume' });
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(200);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    expect(h.runtime.submitPrompt.mock.calls[0][1]).toContain('Resume');
  });

  it('yields a claimed wake to a post arriving during provider setup, then delivers the batch once', async () => {
    await h.complete('Ready');
    let release!: () => void;
    const setup = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.runtime.submitPrompt.mockImplementationOnce(
      async (_id, prompt, _title, _images, options) => {
        await setup;
        try {
          options?.beforeDispatch?.('running');
        } catch (error) {
          // A provider can report the pre-dispatch cancellation as a native
          // failure until it accepts the next prompt.
          const failure = {
            sessionId: h.session.id,
            runPhase: 'error',
            sessionState: 'idle',
            lastError: error instanceof Error ? error.message : String(error),
          };
          h.runtime.getRuntimeState
            .mockResolvedValueOnce(failure)
            .mockResolvedValueOnce(failure);
          throw error;
        }
        options?.onAccepted?.('running');
        h.start(prompt);
      },
    );
    enqueue(h.db, h.lead, {
      kind: 'asked',
      key: 'delayed',
      summary: 'Needs an answer',
    });
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(150);
    const prior = h.db.select().from(schema.sessionCompletionNotices).get()!;
    expect(prior.state).toBe('dispatching');
    const first = h.send('Answer me first', h.root.id);
    await jest.advanceTimersByTimeAsync(150);
    release();
    await jest.advanceTimersByTimeAsync(300);
    expect(h.history.at(-1)?.content).toContain(first.text);
    expect(h.board.row(h.lead.id)).toMatchObject({
      health: 'ok',
      version: h.lead.version,
    });
    expect(h.outbox.ready(h.session.id).map((row) => row.id)).toEqual([
      prior.id,
    ]);
    await h.complete('Human reply');
    const current = h.db.select().from(schema.sessionCompletionNotices).get()!;
    expect(current.state).toBe('accepted');
    expect(current.wakeId).not.toBe(prior.wakeId);
    expect(h.history.at(-1)?.content).toContain('Needs an answer');
    await h.complete('Handled quietly');
    expect(h.thread(h.root.id).map((row) => row.text)).toEqual([
      first.text,
      'Human reply',
    ]);
    expect(
      h.history.filter((row) => row.content?.includes('Needs an answer')),
    ).toHaveLength(1);
    expect(h.board.summary(h.lead.id).pendingUpdates).toBe(0);
  });

  it('serializes a human post between two batches when the first wake has already crossed dispatch', async () => {
    await h.complete('Ready');
    for (let i = 0; i < 17; i++)
      enqueue(h.db, h.lead, {
        kind: 'completed',
        key: 'batch-' + i,
        summary: 'Update ' + i,
      });
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(250);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    expect(h.outbox.ready(h.session.id)).toHaveLength(1);
    const post = h.send('Change direction');
    await h.complete('First batch');
    expect(h.runtime.submitPrompt.mock.calls[1][1]).toContain(post.text);
    expect(h.outbox.ready(h.session.id)).toHaveLength(1);
    await h.complete('Acknowledged');
    expect(h.runtime.submitPrompt.mock.calls[2][1]).toContain('Update 16');
    await h.complete('Second batch');
    expect(h.board.summary(h.lead.id).pendingUpdates).toBe(0);
    expect(h.main().map((row) => row.text)).toEqual([
      'Build it',
      'Ready',
      post.text,
      'Acknowledged',
    ]);
  });

  it('does not strand a human post behind a wake which times out before a runtime event', async () => {
    await h.complete('Ready');
    h.runtime.submitPrompt.mockImplementationOnce(
      () => new Promise<void>(() => undefined),
    );
    enqueue(h.db, h.lead, {
      kind: 'asked',
      key: 'timeout',
      summary: 'Question',
    });
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(150);
    const queued = h.send('After timed out wake');
    await jest.advanceTimersByTimeAsync(400);
    expect(h.messages.get(h.lead.id, queued.id)?.delivery).toBe('queued');
    await jest.advanceTimersByTimeAsync(5200);
    expect(
      h.db.select().from(schema.sessionCompletionNotices).get()?.state,
    ).toBe('unconfirmed');
    expect(h.messages.get(h.lead.id, queued.id)?.delivery).toBe('accepted');
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
  });

  it('keeps new side work alive during paged startup recovery', async () => {
    let leadId = 0;
    for (let i = 1; i <= 32; i++) {
      leadId = h.db
        .insert(schema.orchestrators)
        .values({
          projectId: h.lead.projectId,
          repoId: h.lead.repoId,
          title: 'Extra',
          goal: 'Build',
          requestId: 'extra' + i,
          fingerprint: String(i),
          autonomy: 'ask',
          taskPreset: { provider: 'codex' },
          leadAgent: { provider: 'claude' },
        })
        .returning()
        .get().id;
    }
    let release!: (text: string) => void;
    h.answer.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const recovery = h.dispatch.onApplicationBootstrap();
    const q = h.dispatch.send({
      leadId,
      side: true,
      requestId: 'new-side',
      text: 'During recovery',
    });
    await recovery;
    release('Delivered');
    await jest.advanceTimersByTimeAsync(100);
    expect(h.messages.get(leadId, q.id)?.delivery).toBe('completed');
    expect(
      h.messages.page({ leadId, rootId: q.id }).messages.map((m) => m.text),
    ).toEqual(['Delivered']);
  });

  it('settles an accepted host turn while paused and drains queued input on budget approval', async () => {
    const leadId = h.lead.id;
    h.db
      .update(schema.orchestrators)
      .set({ state: 'paused', budgetCents: 100 })
      .run();
    const pending = h.send('After approval');
    const decision = h.decisions.raise(leadId, {
      kind: 'approval',
      pendingActionKey: 'budget:' + leadId + ':100',
      question: 'Raise budget?',
      options: [{ label: 'Approve' }, { label: 'Decline' }],
      brief: { title: 'Budget', summary: 'Budget reached', evidence: [] },
    });
    await h.complete('Saved while paused');
    expect(h.main().at(-1)?.text).toBe('Saved while paused');
    expect(h.runtime.submitPrompt).not.toHaveBeenCalled();
    await h.service.answer({
      decisionId: decision.id,
      expectedVersion: decision.version,
      requestId: 'approved',
      choice: 'approve',
      delegated: false,
      note: '',
      remember: false,
    });
    await jest.advanceTimersByTimeAsync(200);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    expect(h.messages.get(leadId, pending.id)?.delivery).toBe('accepted');
  });

  it('cancels the initial launch lookup before retrying and never submits the goal again', async () => {
    const cancelled = jest.fn();
    h.runtime.getHistory.mockImplementationOnce(
      untilHistoryCancelled(cancelled),
    );
    await h.complete('Ready');
    await jest.advanceTimersByTimeAsync(5000);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(2);
    expect(h.main().map((row) => row.text)).toEqual(['Build it', 'Ready']);
    expect(h.runtime.submitPrompt).not.toHaveBeenCalled();
  });

  it('uses the exact saved launch prompt to unblock an unconfirmed restart without a new launch', async () => {
    h.db
      .update(schema.orchestratorLaunches)
      .set({ state: 'unconfirmed', error: 'Restarted' })
      .run();
    h.db
      .update(schema.orchestrators)
      .set({ health: 'failed', error: 'Restarted' })
      .run();
    h.send('Next');
    await h.complete('Initial final');
    expect(h.board.row(h.lead.id).health).toBe('ok');
    expect(h.main().at(-1)?.text).toBe('Initial final');
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    expect(h.runtime.submitPrompt.mock.calls[0][1]).toContain('Next');
  });

  it.each([true, false])(
    'recovers older accepted wakes with matching history=%s without losing human input',
    async (matches) => {
      await h.complete('Ready');
      enqueue(h.db, h.lead, {
        kind: 'asked',
        key: 'legacy',
        summary: 'Private',
      });
      const id = h.outbox.ready(h.session.id)[0].id;
      const wakeId = '12345678-1000-4000-8000-012345678901';
      const ids = h.outbox.claim(h.session.id, [id], 'codex');
      h.outbox.bindWake(ids, wakeId);
      h.outbox.record(ids, 'accepted');
      h.start('[Elevenex lead update ' + wakeId + ']');
      h.db.update(schema.orchestratorTurns).set({ delivery: null }).run();
      if (!matches) h.history.pop();
      h.send('New message');
      await h.complete('Routine internal answer');
      await jest.advanceTimersByTimeAsync(4500);
      const notice = h.db.select().from(schema.sessionCompletionNotices).get()!;
      expect(notice.state).toBe(matches ? 'consumed' : 'unconfirmed');
      expect(h.main().map((m) => m.text)).toEqual([
        'Build it',
        'Ready',
        'New message',
      ]);
      expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
      expect(h.runtime.submitPrompt.mock.calls[0][1]).toContain('New message');
    },
  );

  it('does not acknowledge an interrupted decision wake and does not replay it', async () => {
    await h.complete('Ready');
    enqueue(h.db, h.lead, {
      kind: 'decision_answered',
      key: 'answer:1',
      summary: 'Approved',
    });
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(200);
    h.sessions.emit('session-turn-interrupted', { sessionId: h.session.id });
    await h.complete('Late response');
    expect(
      h.db.select().from(schema.sessionCompletionNotices).get()?.state,
    ).toBe('unconfirmed');
    expect(h.main().map((m) => m.text)).toEqual(['Build it', 'Ready']);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
  });

  it('drops late prompt events after Stop and reopens the host on a new human claim', async () => {
    const q = h.send('Stop me', h.root.id);
    await h.complete('Ready');
    h.sessions.emit('session-turn-interrupted', { sessionId: h.session.id });
    h.start(h.runtime.submitPrompt.mock.calls[0][1]);
    await h.complete('Late thread answer');
    expect(h.messages.get(h.lead.id, q.id)?.delivery).toBe('failed');
    expect(h.board.row(h.lead.id).turnInterrupted).toBe(true);
    h.send('Restart', h.root.id);
    await jest.advanceTimersByTimeAsync(200);
    expect(h.board.row(h.lead.id).turnInterrupted).toBe(false);
    await h.complete('Restarted');
    expect(h.thread(h.root.id).map((m) => m.text)).toEqual([
      'Stop me',
      'Restart',
      'Restarted',
    ]);
    expect(h.main().map((m) => m.text)).toEqual(['Build it', 'Ready']);
  });

  it('does not apply an unrelated provider error to a different prompt', async () => {
    const q = h.send('Question', h.root.id);
    await h.complete('Ready');
    h.history.push({
      kind: 'user',
      content: 'Unrelated',
      id: 'foreign',
      timestamp: new Date().toISOString(),
    });
    h.setPhase('error');
    h.dispatch.schedule(h.lead.id);
    await jest.advanceTimersByTimeAsync(200);
    expect(h.messages.get(h.lead.id, q.id)?.delivery).toBe('accepted');
    expect(
      h.dispatch.page({ leadId: h.lead.id, rootId: h.root.id }).messages[0],
    ).toMatchObject({
      progress: { phase: 'syncing', sessionId: h.session.id },
    });
    expect(h.publications.latest(h.session.id)?.delivery?.completed).not.toBe(
      true,
    );
  });

  it('keeps acceptance across history errors and a truncated tail, then releases queued input exactly once', async () => {
    const first = h.send('Please inspect', h.root.id);
    const next = h.send('Next question');
    await h.complete('Ready');
    const prompt = h.history.at(-1)!;
    h.runtime.getHistory.mockRejectedValue(
      new Error('Transcript temporarily unreadable'),
    );
    await h.complete('Verified answer');
    await jest.advanceTimersByTimeAsync(5000);
    const page = () =>
      h.dispatch.page({ leadId: h.lead.id, rootId: h.root.id }).messages;
    expect(page()).toMatchObject([
      {
        id: first.id,
        delivery: 'accepted',
        progress: { phase: 'syncing', sessionId: h.session.id },
      },
    ]);
    expect(page()[0].error).toBeUndefined();
    expect(h.messages.get(h.lead.id, next.id)?.delivery).toBe('queued');
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    h.runtime.getHistory.mockResolvedValue([
      prompt,
      {
        kind: 'assistant',
        id: 'tmp',
        assistantPhase: 'commentary',
        content: 'Private update',
        timestamp: prompt.timestamp,
      },
    ]);
    h.dispatch.schedule(h.lead.id);
    await jest.advanceTimersByTimeAsync(100);
    expect(page()).toHaveLength(1);
    expect(page()[0].delivery).toBe('accepted');
    h.runtime.getHistory.mockImplementation(() =>
      Promise.resolve(h.history.slice()),
    );
    await jest.advanceTimersByTimeAsync(61000);
    expect(page().map((m) => m.text)).toEqual([first.text, 'Verified answer']);
    expect(page()[0].progress).toBeUndefined();
    expect(h.messages.get(h.lead.id, next.id)?.delivery).toBe('accepted');
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
    expect(h.runtime.submitPrompt.mock.calls[1][1]).toContain(next.text);
    expect(h.send(first.text, h.root.id).id).toBe(first.id);
  });

  it('ends automatic history reads, then checks only the exact selected receipt without resending', async () => {
    const first = h.send('Recover after the retry window', h.root.id);
    await h.complete('Ready');
    h.runtime.getHistory.mockClear().mockResolvedValue([]);
    await h.complete('The saved final');
    await jest.advanceTimersByTimeAsync(120_000);
    const attempts = h.runtime.getHistory.mock.calls.length;
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThanOrEqual(6);
    const input = {
      leadId: h.lead.id,
      rootId: h.root.id,
      view: 'main' as const,
      before: first.id + 1,
      limit: 1,
    };
    const pending = await h.controller.leadMessages({ input });
    expect(pending.messages).toMatchObject([
      { id: first.id, delivery: 'accepted', progress: { phase: 'syncing' } },
    ]);
    await jest.advanceTimersByTimeAsync(3_600_000);
    h.dispatch.schedule(h.lead.id);
    await jest.advanceTimersByTimeAsync(200);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(attempts);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    await expect(
      h.controller.leadMessages({
        input: {
          ...input,
          checkMessageId: first.id + 50,
          before: first.id + 51,
        },
      }),
    ).rejects.toThrow('no longer available');
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(attempts);
    h.runtime.getHistory.mockImplementation(() =>
      Promise.resolve(h.history.slice()),
    );
    const check = () =>
      h.controller.leadMessages({
        input: { ...input, checkMessageId: first.id },
      });
    const both = Promise.all([check(), check()]);
    await jest.advanceTimersByTimeAsync(200);
    for (const result of await both) {
      expect(result.messages).toMatchObject([
        { id: first.id, delivery: 'completed' },
      ]);
    }
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(attempts + 1);
    expect(h.thread(h.root.id).map((row) => row.text)).toEqual([
      first.text,
      'The saved final',
    ]);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    await check();
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(attempts + 1);
  });

  it('cancels a hung history read, then permits one exact manual check without replay', async () => {
    const first = h.send('Check once');
    await h.complete('Ready');
    const cancelled = jest.fn();
    h.runtime.getHistory
      .mockClear()
      .mockImplementationOnce(untilHistoryCancelled(cancelled));
    await h.complete('Fresh answer');
    await jest.advanceTimersByTimeAsync(29_000);
    expect(cancelled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2000);
    expect(cancelled).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(3_600_000);
    h.dispatch.schedule(h.lead.id);
    await jest.advanceTimersByTimeAsync(200);
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(1);
    expect(h.messages.get(h.lead.id, first.id)?.delivery).toBe('accepted');
    const check = h.controller.leadMessages({
      input: {
        leadId: h.lead.id,
        view: 'main',
        before: first.id + 1,
        checkMessageId: first.id,
        limit: 1,
      },
    });
    await jest.advanceTimersByTimeAsync(200);
    expect((await check).messages[0].delivery).toBe('completed');
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(2);
    expect(h.main().at(-1)?.text).toBe('Fresh answer');
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
  });

  it('never overlaps a non-cancellable read and accepts a late matching native final once', async () => {
    const first = h.send('Only once');
    await h.complete('Ready');
    const prompt = h.history.at(-1)!;
    const finish = h.runtime.submitPrompt.mock.calls[0][4]!.onTurnFinal!;
    let late!: (items: AgentTranscriptItem[]) => void;
    h.runtime.getHistory.mockClear().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          late = resolve;
        }),
    );
    await h.complete('Fresh answer');
    await jest.advanceTimersByTimeAsync(3_600_000);
    const check = h.controller.leadMessages({
      input: {
        leadId: h.lead.id,
        view: 'main',
        before: first.id + 1,
        checkMessageId: first.id,
        limit: 1,
      },
    });
    await jest.advanceTimersByTimeAsync(2000);
    expect((await check).messages[0].delivery).toBe('accepted');
    expect(h.runtime.getHistory).toHaveBeenCalledTimes(1);
    finish('unrelated', 'Unrelated answer');
    expect(h.messages.get(h.lead.id, first.id)?.delivery).toBe('accepted');
    finish(prompt.id, 'Fresh answer');
    finish(prompt.id, 'Duplicate');
    expect(h.messages.get(h.lead.id, first.id)?.delivery).toBe('completed');
    late([
      ...h.history.slice(0, -1),
      { ...h.history.at(-1)!, content: 'Stale answer' },
    ]);
    await jest.advanceTimersByTimeAsync(200);
    expect(h.main().map((row) => row.text)).toEqual([
      'Build it',
      first.text,
      'Ready',
      'Fresh answer',
    ]);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
  });

  it('restores a previously downgraded receipt on bootstrap and waits for one slow read past the old deadline', async () => {
    const first = h.send('Recover this');
    const queued = h.send('Continue after recovery');
    await h.complete('Initial');
    expect(
      h.messages.transition(h.lead.id, first.id, ['accepted'], 'unconfirmed', {
        error: 'Delivery is unconfirmed.',
      }),
    ).toBe(true);
    h.dispatch.onModuleDestroy();
    h.setPhase('idle');
    const recovered = h.makeDispatch();
    let release!: (items: AgentTranscriptItem[]) => void;
    h.runtime.getHistory.mockClear().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    try {
      await recovered.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(6000);
      recovered.schedule(h.lead.id);
      await jest.advanceTimersByTimeAsync(12000);
      expect(h.runtime.getHistory).toHaveBeenCalledTimes(1);
      const current = recovered
        .page({ leadId: h.lead.id })
        .messages.find((m) => m.id === first.id);
      expect(current).toMatchObject({
        delivery: 'accepted',
        progress: { phase: 'syncing' },
      });
      expect(current?.error).toBeUndefined();
      expect(h.messages.get(h.lead.id, queued.id)?.delivery).toBe('queued');
      release([
        ...h.history,
        {
          kind: 'assistant',
          id: 'verified',
          assistantPhase: 'final',
          content: 'Done once',
          timestamp: new Date().toISOString(),
        },
      ]);
      await jest.advanceTimersByTimeAsync(100);
      expect(h.messages.get(h.lead.id, first.id)?.delivery).toBe('completed');
      expect(h.main().filter((m) => m.text === 'Done once')).toHaveLength(1);
      expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
      expect(h.runtime.submitPrompt.mock.calls[1][1]).toContain(queued.text);
    } finally {
      recovered.onModuleDestroy();
    }
  });

  it('publishes the matching native final once without polling history, retaining cards and isolating progress', async () => {
    const first = h.send('Inspect in a thread', h.root.id);
    const second = h.send('Wait for the result');
    await h.complete('Ready');
    const prompt = h.history.at(-1)!;
    const finish = h.runtime.submitPrompt.mock.calls[0][4]!.onTurnFinal!;
    h.runtime.getHistory.mockClear();
    h.service.setLeadProgress(h.session.id, first.id, 'Tests are running');
    const thread = () =>
      h.dispatch.page({ leadId: h.lead.id, rootId: h.root.id }).messages;
    expect(thread()[0]).toMatchObject({
      delivery: 'accepted',
      progress: {
        phase: 'active',
        milestone: 'Tests are running',
        sessionId: h.session.id,
      },
    });
    expect(
      h.dispatch
        .page({ leadId: h.lead.id })
        .messages.find((m) => m.id === second.id)?.progress,
    ).toBeUndefined();
    annotateTurn(h.db, h.session.id, { decisionId: 7 });
    finish('unrelated', 'Do not publish');
    expect(thread()).toHaveLength(1);
    finish(prompt.id, 'Verified');
    finish(prompt.id, 'Duplicate');
    expect(thread()).toMatchObject([
      { delivery: 'completed' },
      { text: 'Verified', cards: { leadDecisionIds: [7] } },
    ]);
    expect(thread()[0].progress).toBeUndefined();
    expect(
      h.publications.latest(h.session.id)?.delivery?.publicProgress,
    ).toBeUndefined();
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    await h.complete('Verified');
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
    finish(prompt.id, 'Late callback');
    expect(h.messages.get(h.lead.id, second.id)?.delivery).toBe('accepted');
    expect(thread()).toHaveLength(2);
  });

  it('does not publish a delayed final after interruption or acknowledge unrelated activity', async () => {
    const first = h.send('Stop before recovery');
    await h.complete('Ready');
    const prompt = h.history.at(-1)!;
    const finish = h.runtime.submitPrompt.mock.calls[0][4]!.onTurnFinal!;
    let release!: (items: AgentTranscriptItem[]) => void;
    h.runtime.getHistory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await h.complete('Late answer');
    h.sessions.emit('session-turn-interrupted', { sessionId: h.session.id });
    expect(h.runtime.getHistory.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(
      true,
    );
    release(h.history);
    finish(prompt.id, 'Late answer');
    await jest.advanceTimersByTimeAsync(200);
    expect(h.messages.get(h.lead.id, first.id)?.delivery).toBe('failed');
    expect(h.main().some((row) => row.text === 'Late answer')).toBe(false);
  });

  it('waits for the native slot to be released even if idle is reported during cleanup', async () => {
    const first = h.send('Finish first');
    const next = h.send('Continue only after cleanup');
    await h.complete('Ready');
    const prompt = h.history.at(-1)!;
    h.runtime.submitPrompt.mock.calls[0][4]!.onTurnFinal!(
      prompt.id,
      'Completed',
    );
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.runtime.pendingTurnRelease.mockReturnValue(cleanup);
    await h.complete('Completed');
    h.runtime.getRuntimeState.mockClear();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.runtime.getRuntimeState).not.toHaveBeenCalled();
    expect(h.messages.get(h.lead.id, first.id)?.delivery).toBe('completed');
    expect(h.messages.get(h.lead.id, next.id)?.delivery).toBe('queued');
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    h.runtime.pendingTurnRelease.mockReturnValue(undefined);
    release();
    await jest.advanceTimersByTimeAsync(200);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
    expect(h.messages.get(h.lead.id, next.id)?.delivery).toBe('accepted');
  });

  it('keeps an explicit post and its cards without publishing an automatic answer or a progress line', async () => {
    const first = h.send('Use an explicit reply');
    await h.complete('Ready');
    const prompt = h.history.at(-1)!;
    h.service.setLeadProgress(h.session.id, first.id, 'Checking the patch');
    const explicit = h.publications.post(h.session.id, {
      requestId: 'explicit',
      text: 'Submitted',
      rootId: first.id,
    });
    expect(
      h.dispatch
        .page({ leadId: h.lead.id })
        .messages.find((row) => row.id === first.id)?.progress?.milestone,
    ).toBeUndefined();
    annotateTurn(h.db, h.session.id, { decisionId: 99 });
    h.runtime.submitPrompt.mock.calls[0][4]!.onTurnFinal!(
      prompt.id,
      'Do not publish this',
    );
    await h.complete('Do not publish this');
    expect(h.thread(first.id)).toMatchObject([
      { id: explicit.id, text: 'Submitted', cards: { leadDecisionIds: [99] } },
    ]);
    expect(h.messages.get(h.lead.id, first.id)?.delivery).toBe('completed');
    expect(h.main().map((row) => row.text)).not.toContain(
      'Do not publish this',
    );
  });

  it('preserves a card-only result on the matching thread without promoting progress to a final', async () => {
    const first = h.send('Review this', h.root.id);
    await h.complete('Ready');
    h.service.setLeadProgress(h.session.id, first.id, 'Checking the plan');
    annotateTurn(h.db, h.session.id, { decisionId: 7 });
    await h.complete('');
    const thread = readLeadMessagePage(
      h.dispatch.page({ leadId: h.lead.id, rootId: h.root.id }),
    );
    expect(thread.messages).toMatchObject([
      { id: first.id, delivery: 'completed' },
      { author: 'lead', text: '', cards: { leadDecisionIds: [7] } },
    ]);
    expect(JSON.stringify(thread)).not.toContain('Checking the plan');
  });

  it('blocks wake dispatch during slow recovery and reconciles each batch separately', async () => {
    const first = h.send('Coordinate');
    await h.complete('Ready');
    let release!: (items: AgentTranscriptItem[]) => void;
    h.runtime.getHistory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await h.complete('Public answer');
    enqueue(h.db, h.lead, {
      key: 'finished',
      kind: 'completed',
      summary: 'private outcome',
    });
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(8000);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    expect(h.outbox.ready(h.session.id)).toHaveLength(1);
    release(h.history.slice());
    await jest.advanceTimersByTimeAsync(300);
    expect(h.messages.get(h.lead.id, first.id)?.delivery).toBe('completed');
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(2);
    expect(h.runtime.submitPrompt.mock.calls[1][1]).toContain(
      'private outcome',
    );
    await h.complete('Silent wake');
    expect(h.main().map((row) => row.text)).toEqual([
      'Build it',
      first.text,
      'Ready',
      'Public answer',
    ]);
  });

  it('rejects late history and native callbacks after the host was replaced', async () => {
    const first = h.send('Inspect');
    await h.complete('Ready');
    const prompt = h.history.at(-1)!;
    let release!: (items: AgentTranscriptItem[]) => void;
    h.runtime.getHistory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await h.complete('Stale');
    h.db.update(schema.orchestrators).set({ sessionId: null }).run();
    release(h.history);
    h.runtime.submitPrompt.mock.calls[0][4]!.onTurnFinal!(prompt.id, 'Stale');
    await jest.advanceTimersByTimeAsync(100);
    expect(h.main().some((row) => row.text === 'Stale')).toBe(false);
    expect(
      h.dispatch
        .page({ leadId: h.lead.id })
        .messages.find((row) => row.id === first.id)?.progress,
    ).toBeUndefined();
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
  });

  it('accepts busy posts, serializes replies ahead of batched worker updates and suppresses routine finals', async () => {
    const first = h.send('Question');
    const second = h.send('Follow-up', first.id);
    expect(h.send('Question').id).toBe(first.id);
    const wake = (kind: string) =>
      enqueue(h.db, h.lead, { kind, key: kind, summary: 'private ' + kind });
    wake('task_started');
    wake('completed');
    wake('asked');
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(500);
    expect(h.runtime.submitPrompt).not.toHaveBeenCalled();
    await h.complete('Initial reply');
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    expect(h.runtime.submitPrompt.mock.calls[0][1]).toContain('Question');
    expect(h.messages.get(h.lead.id, second.id)?.delivery).toBe('queued');
    await h.complete('First reply');
    expect(h.runtime.submitPrompt.mock.calls[1][1]).toContain(
      'thread rootId=' + first.id,
    );
    await h.complete('Thread answer');
    expect(h.thread(first.id).map((m) => m.text)).toEqual([
      'Follow-up',
      'Thread answer',
    ]);
    expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(3);
    const last = h.runtime.submitPrompt.mock.calls[2];
    expect(last[1]).toContain('private completed');
    expect(last[1]).toContain('private asked');
    expect(last[1]).not.toContain('private task_started');
    expect(last[4]?.preferSteering).not.toBe(true);
    expect(last[4]?.queue).toBe(true);
    await h.complete('Routine internal bookkeeping');
    expect(h.main().map((m) => m.text)).toEqual([
      'Build it',
      'Question',
      'Initial reply',
      'First reply',
    ]);
    expect(h.board.summary(h.lead.id).pendingUpdates).toBe(0);
    h.dispatch.markRead({ leadId: h.lead.id, throughId: h.main().at(-1)!.id });
    expect(h.board.summary(h.lead.id).unread).toBe(true);
    h.dispatch.markRead({
      leadId: h.lead.id,
      rootId: first.id,
      throughId: h.thread(first.id).at(-1)!.id,
    });
    expect(h.board.summary(h.lead.id).unread).toBe(false);
  });

  it('publishes one explicit response with the turn cards, and one milestone during a wake', async () => {
    const args = {
      text: 'Ready to review',
      rootId: h.root.id,
      requestId: 'deliver',
    };
    const posted = h.publications.post(h.session.id, args);
    expect(h.publications.post(h.session.id, args).id).toBe(posted.id);
    annotateTurn(h.db, h.session.id, {
      decisionId: 7,
      handoff: {
        taskId: 22,
        ownershipVersion: 3,
        taskTitle: 'Review',
        tool: 'changes',
        title: 'Inspect',
      },
    });
    await h.complete('Redundant final');
    expect(h.thread(h.root.id)).toMatchObject([
      {
        text: 'Ready to review',
        cards: { leadDecisionIds: [7], leadHandoff: { taskId: 22 } },
      },
    ]);
    enqueue(h.db, h.lead, {
      key: 'review',
      kind: 'completed',
      summary: 'Review finished',
    });
    h.sessions.emit('session-handoff-changed', { sessionId: h.session.id });
    await jest.advanceTimersByTimeAsync(250);
    annotateTurn(h.db, h.session.id, { notable: true, milestone: 'Milestone' });
    await h.complete('Consolidated handoff');
    expect(h.main().map((m) => m.text)).toEqual([
      'Build it',
      'Consolidated handoff',
    ]);
    expect(h.main().at(-1)?.cards?.leadUpdate).toBeUndefined();
  });

  it('routes MCP posts and public reads through the active host and the same desktop thread', async () => {
    const catalog = orchestratorCatalog('lead');
    const ctx = {
      agentSessionId: h.session.id,
      services: { orchestrators: h.service },
    } as unknown as ToolContext;
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const tool = catalog.find((t) => t.name === name)!;
      const input = z.object(tool.inputShape).parse(args);
      return (
        orchestratorAuthority(tool, input, ctx) ??
        (await tool.handler(input, ctx))
      );
    };
    const side = h.send('Private context', undefined, true);
    const request = {
      destination: 'thread',
      rootId: h.root.id,
      text: 'Explicit thread answer',
      requestId: 'reply-once',
    };
    await expect(
      invoke('read_lead_messages', { rootId: side.id }),
    ).rejects.toThrow();
    await expect(
      invoke('post_lead_message', { ...request, rootId: side.id }),
    ).rejects.toThrow();
    const first = await invoke('post_lead_message', request);
    expect(await invoke('post_lead_message', request)).toEqual(first);
    const read = await invoke('read_lead_messages', { rootId: h.root.id });
    expect(JSON.stringify(read.data)).toContain(request.text);
    expect(JSON.stringify(read.data)).not.toContain('Private context');
    await h.complete('Redundant final');
    const page = await h.controller.leadMessages({
      input: { leadId: h.lead.id, rootId: h.root.id },
    });
    expect(page.messages.map((m) => m.text)).toEqual([request.text]);
    expect(h.main().map((m) => m.text)).toEqual(['Build it']);
    h.db.update(schema.orchestrators).set({ sessionId: null }).run();
    await expect(invoke('post_lead_message', request)).rejects.toThrow();
    await expect(invoke('read_lead_messages', {})).rejects.toThrow();
  });

  it('keeps side replies, failures, permissions and host context independent', async () => {
    const q = h.send('Private', undefined, true);
    h.answer.mockRejectedValueOnce(new Error('secret diagnostics'));
    const other = h.send('Second', q.id);
    await jest.advanceTimersByTimeAsync(100);
    expect(h.thread(q.id).map((m) => m.text)).toEqual([
      'Second',
      'Isolated: Private',
    ]);
    expect(h.messages.get(h.lead.id, other.id)).toMatchObject({
      delivery: 'failed',
    });
    expect(h.messages.get(h.lead.id, other.id)?.error).not.toContain('secret');
    expect(h.runtime.submitPrompt).not.toHaveBeenCalled();
    expect(() => h.publications.read(h.session.id, { rootId: q.id })).toThrow();
    expect(() =>
      h.publications.post(h.session.id, {
        rootId: q.id,
        text: 'Bad',
        requestId: 'bad',
      }),
    ).toThrow();
    expect(() => h.publications.read(999, {})).toThrow();
    expect(h.publications.read(h.session.id, {}).unreadSide).toBe(0);
    h.send('Continue');
    await h.complete('Done');
    expect(h.runtime.submitPrompt.mock.calls[0][1]).not.toContain('Private');
    expect(h.board.row(h.lead.id).version).toBe(h.lead.version);
  });

  it('never retries an uncertain dispatch, then binds a late receipt and recovers the final once', async () => {
    h.runtime.submitPrompt.mockImplementationOnce(
      async (_id, _prompt, _title, _images, options) => {
        options?.beforeDispatch?.();
        await new Promise<void>(() => undefined);
      },
    );
    const q = h.send('Do this once');
    await h.complete('Ready');
    await jest.advanceTimersByTimeAsync(16000);
    expect(h.messages.get(h.lead.id, q.id)?.delivery).toBe('unconfirmed');
    expect(
      h.dispatch
        .page({ leadId: h.lead.id })
        .messages.find((row) => row.id === q.id)?.progress,
    ).toEqual({ phase: 'unconfirmed', sessionId: h.session.id });
    expect(h.send(q.text).id).toBe(q.id);
    h.dispatch.onModuleDestroy();
    const restarted = h.makeDispatch();
    try {
      await restarted.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(5000);
      expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
      const prompt = h.runtime.submitPrompt.mock.calls[0][1];
      h.history.push(
        {
          kind: 'user',
          id: 'late',
          content: prompt,
          timestamp: new Date().toISOString(),
        },
        {
          kind: 'assistant',
          id: 'final',
          assistantPhase: 'final',
          content: 'Done once',
          timestamp: new Date().toISOString(),
        },
      );
      // No new runtime event or user retry. The saved receipt appears after
      // the initial three retries and must still release the original send.
      await jest.advanceTimersByTimeAsync(16000);
      expect(h.messages.get(h.lead.id, q.id)?.delivery).toBe('completed');
      restarted.schedule(h.lead.id);
      await jest.advanceTimersByTimeAsync(150);
      expect(h.main().filter((m) => m.text === 'Done once')).toHaveLength(1);
      expect(h.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    } finally {
      restarted.onModuleDestroy();
    }
  });

  it('holds paused messages, rejects closed submissions and cancels outstanding side work', async () => {
    h.answer.mockImplementationOnce(() => new Promise<string>(() => undefined));
    const q = h.send('Side', undefined, true);
    h.db
      .update(schema.orchestrators)
      .set({ state: 'paused' })
      .where(eq(schema.orchestrators.id, h.lead.id))
      .run();
    const later = h.send('Later');
    expect(() =>
      h.publications.post(h.session.id, { text: 'bad', requestId: 'bad' }),
    ).toThrow();
    await h.complete('Finished');
    expect(h.runtime.submitPrompt).not.toHaveBeenCalled();
    h.dispatch.close(h.lead.id);
    h.db.update(schema.orchestrators).set({ state: 'closed' }).run();
    expect(h.answer.mock.calls[0][2]?.aborted).toBe(true);
    expect(h.messages.get(h.lead.id, q.id)?.delivery).toBe('failed');
    expect(h.messages.get(h.lead.id, later.id)?.delivery).toBe('failed');
    expect(() => h.send('Too late')).toThrow();
  });
});
