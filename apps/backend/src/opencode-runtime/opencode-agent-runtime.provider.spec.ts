import type { TurnChangeCapture, TurnChangesService } from '../agent-runtime/turn-changes.service.js';
/* Async mocks intentionally implement the native promise API without I/O. */
/* eslint-disable @typescript-eslint/require-await */
import { EventEmitter } from 'node:events';
import { OpenCodeAgentRuntimeProvider } from './opencode-agent-runtime.provider.js';
import { OpenCodeServer } from './opencode-server.js';
import type { OpenCodeClient } from './opencode-client.js';
import type { OpenCodeClient as NativeClient } from '@opencode/client';
import { createOpenCodeV2Client } from './opencode-v2-client.js';
import type { Event, Message, Part } from '@opencode-ai/sdk/v2/client';
import type { SessionsService } from '../sessions/sessions.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import type { ClaudeHooksService } from '../claude-hooks/claude-hooks.service.js';
import type { SessionTitleService } from '../session-title/session-title.service.js';
import type { OpenCodeCatalogService } from './opencode-catalog.service.js';
import type { McpAgentTokenService } from '../mcp/identity/mcp-agent-token.service.js';
import type { ClaudeRuntimeEvent } from '../claude-runtime/claude-runtime.types.js';

jest.mock('./opencode-server.js', () => ({ OpenCodeServer: jest.fn() }));
jest.mock('../sessions/sessions.service.js', () => ({ SessionsService: class SessionsService {} }));
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function fixture(nativeSessionId = '-1', changes?: Pick<TurnChangesService, 'begin' | 'finish' | 'forSession' | 'openCodeTool'>) {
  const events: Event[] = [
    { id: 'connected', type: 'server.connected', properties: {} },
  ];
  let notify = () => {};
  const messages: { info: Message; parts: Part[] }[] = [];
  let savedId = nativeSessionId;
  const turn = deferred<{ data: undefined }>();
  const client = {
    childHistory: jest.fn(async (_id: string, _cursor?: string, _signal?: AbortSignal): Promise<{ messages: typeof messages; next?: string }> => ({ messages, next: 'older' })),
    event: {
      subscribe: jest.fn(
        async (_input: unknown, options: { signal: AbortSignal }) => ({
          stream: (async function* () {
            while (!options.signal.aborted) {
              if (!events.length)
                await new Promise<void>((resolve) => {
                  notify = resolve;
                  options.signal.addEventListener('abort', resolve, {
                    once: true,
                  });
                });
              while (events.length) yield events.shift()!;
            }
          })(),
        }),
      ),
    },
    session: {
      create: jest.fn(async () => ({ data: { id: 's' } })),
      prompt: jest.fn(() => turn.promise),
      messages: jest.fn(async () => ({ data: messages })),
      get: jest.fn(async () => ({ data: { id: 's' } })),
      status: jest.fn(async () => ({ data: {} })),
      abort: jest.fn(async () => {
        turn.resolve({ data: undefined });
        return { data: true };
      }),
      update: jest.fn(async () => ({ data: {} })),
      children: jest.fn(async () => ({ data: [] })),
      deleteMessage: jest.fn(async () => ({ data: true })),
      fork: jest.fn(async () => ({ data: { id: 'forked' } })),
      delete: jest.fn(async () => ({ data: true })),
    },
    permission: {
      list: jest.fn(async () => ({ data: [] })),
      reply: jest.fn(async () => ({ data: true })),
    },
    question: {
      list: jest.fn(async () => ({ data: [] })),
      reply: jest.fn(async () => ({ data: true })),
      reject: jest.fn(async () => ({ data: true })),
    },
    provider: {
      list: jest.fn(async () => ({
        data: { all: [], connected: [], default: {} },
      })),
    },
    config: { get: jest.fn(async () => ({ data: {} })) },
    global: { health: jest.fn(async () => ({ data: { version: '2' } })) },
    command: { list: jest.fn(async () => ({ data: [] })) },
  };
  const server = Object.assign(new EventEmitter(), {
    start: jest.fn(async () => client as unknown as OpenCodeClient),
    close: jest.fn(),
  });
  (OpenCodeServer as jest.Mock).mockImplementation(() => server);
  const sessions = {
    findOne: jest.fn(async (id: number) => ({
      id,
      surface: 'session',
      worktreePath: '/tmp/repo',
      opencodeSessionId: savedId,
      planMode: false,
      name: 'Named',
    })),
    updateOpenCodeSessionId: jest.fn(async (_id: number, id: string) => {
      savedId = id;
    }),
    replaceEditedConversation: jest.fn((_id: number, _provider: string, _previous: string, id: string) => {
      savedId = id;
    }),
    markCompletionUnreviewed: jest.fn(async () => {}),
    updatePlanMode: jest.fn(async () => {}),
  };
  const catalog = Object.assign(new EventEmitter(), {
    getModelCatalog: jest.fn(async () => ({
      models: [],
      providerDefaultModelId: null,
    })),
    getAuthStatus: jest.fn(async () => ({ authenticated: true })),
    models: new Map(),
  });
  const provider = new OpenCodeAgentRuntimeProvider(
    sessions as unknown as SessionsService,
    {
      getAgentProviderDefaults: () => ({ model: null, reasoningEffort: null }),
    } as SettingsService,
    { updateRuntimeActivity: jest.fn() } as unknown as ClaudeHooksService,
    { isAutoGeneratedName: () => false } as SessionTitleService,
    catalog as unknown as OpenCodeCatalogService,
    {
      ensureToken: jest.fn().mockResolvedValue('evx_opencode_test'),
    } as unknown as McpAgentTokenService,
    changes as TurnChangesService | undefined,
  );
  provider.onModuleInit();
  return {
    provider,
    catalog,
    client,
    server,
    sessions,
    turn,
    messages,
    send(event: Event) {
      events.push(event);
      notify();
    },
  };
}

describe('OpenCode runtime lifecycle', () => {
  afterEach(() => jest.clearAllMocks());
  it('keeps a delegated model and variant through project catalog initialization', async () => {
    const f = fixture();
    const selection = {
      ...await f.sessions.findOne(1),
      agentSelection: { provider: 'opencode', model: 'local/reviewer', reasoningEffort: 'thorough' },
    };
    f.sessions.findOne.mockResolvedValue(selection);
    try {
      const receipt = jest.fn();
      await f.provider.submitPrompt(1, 'Review', undefined, undefined, { onAccepted: receipt });
      await tick();
      expect(receipt).toHaveBeenCalledWith('running');
      expect(f.client.session.prompt).toHaveBeenCalledWith(expect.objectContaining({
        model: { providerID: 'local', modelID: 'reviewer' }, variant: 'thorough',
      }), expect.anything());
    } finally { f.provider.onModuleDestroy(); }
  });

  it('lists owned child activity and stops only that child after native confirmation', async () => {
    const f = fixture('s');
    f.catalog.getAuthStatus.mockImplementation(async () => ({ authenticated: true, installed: true }));
    Object.assign(f.client.session, { get: jest.fn(async ({ sessionID }: { sessionID: string }) => ({ data: {
      id: sessionID, parentID: sessionID === 'child' ? 's' : undefined, title: 'Review transaction', time: { created: 1 },
    } })) });
    try {
      await f.provider.getRuntimeState(1);
      f.send({ id: 'question', type: 'question.asked', properties: { id: 'q', sessionID: 'child', questions: [] } });
      await tick();
      expect((await f.provider.getRuntimeState(1)).subagents[0].executionStatus).toBe('waiting');
      f.send({ id: 'child-step', type: 'message.part.updated', properties: { part: {
        id: 'child-text', messageID: 'child-message', sessionID: 'child', type: 'text', text: 'Checking the unique constraint',
      } } });
      await tick();
      expect((await f.provider.getRuntimeState(1)).backgroundWork).toMatchObject([{ id: 'subagent:child', detail: 'Checking the unique constraint' }]);
      await f.provider.stopSubagent(1, 'child');
      expect(f.client.session.abort).toHaveBeenCalledTimes(1);
      expect(f.client.session.abort).toHaveBeenCalledWith({ sessionID: 'child' });
      const state = await f.provider.getRuntimeState(1);
      expect(state.backgroundWork).toEqual([]);
      expect(state.subagents[0]).toMatchObject({ executionStatus: 'interrupted', stoppedByUser: true });
      await expect(f.provider.stopSubagent(1, 's')).rejects.toThrow('no longer');
    } finally { f.provider.onModuleDestroy(); }
  });
  it('can read pre-start state without launching or pinning the harness', async () => {
    const f = fixture();
    f.catalog.getAuthStatus.mockImplementation(async () => ({ authenticated: true, installed: true }));
    try {
      await f.provider.getRuntimeState(1, { initialize: false });
      expect(f.server.start).not.toHaveBeenCalled();
      expect(f.sessions.updateOpenCodeSessionId).not.toHaveBeenCalled();
      await f.provider.getRuntimeState(1);
      expect(f.server.start).toHaveBeenCalledTimes(1);
    } finally { f.provider.onModuleDestroy(); }
  });
  it('stops a V2 prompt during preparation without dispatching or closing the runtime', async () => {
    const f = fixture('s');
    const configuring = deferred<void>();
    const release = deferred<void>();
    const native = {
      get: jest.fn(async () => {
        configuring.resolve();
        await release.promise;
        return { location: { directory: '/tmp/repo' } };
      }),
      prompt: jest.fn(),
      interrupt: jest.fn(),
      wait: jest.fn(),
    };
    const adapter = createOpenCodeV2Client(
      { session: native } as unknown as NativeClient,
      '/tmp/repo',
    );
    Object.assign(f.client.session, {
      prompt: adapter.session.prompt,
      abort: adapter.session.abort,
    });
    try {
      await f.provider.submitPrompt(1, 'first');
      await configuring.promise;
      const stopping = f.provider.interrupt(1);
      await tick();
      release.resolve();
      await stopping;
      expect(native.prompt).not.toHaveBeenCalled();
      expect(f.sessions.markCompletionUnreviewed).not.toHaveBeenCalled();
      expect(await f.provider.getRuntimeState(1)).toMatchObject({
        runPhase: 'idle',
        canInterrupt: false,
        lastError: null,
      });
      expect(f.server.close).not.toHaveBeenCalled();
      const lifetime = f.client.event.subscribe.mock.calls[0][1].signal;
      expect(lifetime.aborted).toBe(false);

      // The next turn has a new signal and can use the same live runtime.
      const next = jest.fn(
        async (_input: unknown, options: { signal: AbortSignal }) => {
          expect(options.signal.aborted).toBe(false);
          expect(options.signal).not.toBe(lifetime);
          return { data: undefined };
        },
      );
      Object.assign(f.client.session, { prompt: next });
      await f.provider.submitPrompt(1, 'next');
      await tick();
      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      f.provider.onModuleDestroy();
    }
  });

  it('keeps Stop pending until native interruption is confirmed, even after the local run ends', async () => {
    const f = fixture();
    const aborted = deferred<{ data: boolean }>();
    f.client.session.abort.mockImplementation(() => aborted.promise);
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      const stopping = f.provider.interrupt(1);
      await tick();
      f.turn.resolve({ data: undefined });
      await tick();
      f.send({
        id: 'idle',
        type: 'session.status',
        properties: { sessionID: 's', status: { type: 'idle' } },
      });
      await tick();
      expect(await f.provider.getRuntimeState(1)).toMatchObject({
        runPhase: 'running',
        canInterrupt: true,
      });
      aborted.resolve({ data: true });
      await stopping;
      expect(await f.provider.getRuntimeState(1)).toMatchObject({
        runPhase: 'idle',
        canInterrupt: false,
      });
    } finally {
      f.provider.onModuleDestroy();
    }
  });

  it.each(['detached', 'mcp'])(
    'evicts a %s runtime after confirmed interruption',
    async (connection) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const f = fixture();
      const aborted = deferred<{ data: boolean }>();
      f.client.session.abort.mockImplementation(() => aborted.promise);
      try {
        if (connection === 'detached') f.provider.onClientAttached(1);
        await f.provider.submitPrompt(1, 'first');
        await tick();
        if (connection === 'detached') f.provider.onClientDetached(1);

        const stopping = f.provider.interrupt(1);
        await tick();
        f.turn.resolve({ data: undefined });
        await tick();
        jest.advanceTimersByTime(5 * 60_000);
        expect(f.server.close).not.toHaveBeenCalled();

        aborted.resolve({ data: true });
        await stopping;
        expect(await f.provider.getRuntimeState(1)).toMatchObject({
          runPhase: 'idle',
          canInterrupt: false,
          warmState: 'warm',
        });
        jest.advanceTimersByTime(5 * 60_000 - 1);
        expect(f.server.close).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(f.server.close).toHaveBeenCalledTimes(1);
        expect((await f.provider.getRuntimeState(1)).warmState).toBe('cold');
      } finally {
        aborted.resolve({ data: true });
        f.provider.onModuleDestroy();
        jest.useRealTimers();
      }
    },
  );

  it('keeps an unconfirmed stop alive and evicts after a successful retry', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const f = fixture();
    const retried = deferred<{ data: boolean }>();
    f.client.session.abort
      .mockRejectedValueOnce(new Error('interrupt failed'))
      .mockImplementationOnce(() => retried.promise);
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      await expect(f.provider.interrupt(1)).rejects.toThrow('interrupt failed');
      f.turn.resolve({ data: undefined });
      await tick();
      jest.advanceTimersByTime(10 * 60_000);
      expect(f.server.close).not.toHaveBeenCalled();
      expect(await f.provider.getRuntimeState(1)).toMatchObject({
        runPhase: 'error',
        canInterrupt: true,
      });

      const stopping = f.provider.interrupt(1);
      await tick();
      jest.advanceTimersByTime(5 * 60_000);
      expect(f.server.close).not.toHaveBeenCalled();
      retried.resolve({ data: true });
      await stopping;
      expect(await f.provider.getRuntimeState(1)).toMatchObject({
        runPhase: 'idle',
        canInterrupt: false,
      });
      jest.advanceTimersByTime(5 * 60_000);
      expect(f.server.close).toHaveBeenCalledTimes(1);
      expect((await f.provider.getRuntimeState(1)).warmState).toBe('cold');
    } finally {
      retried.resolve({ data: true });
      f.provider.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('surfaces failure to confirm native interruption', async () => {
    const f = fixture();
    f.client.session.abort.mockRejectedValue(new Error('interrupt failed'));
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      await expect(f.provider.interrupt(1)).rejects.toThrow('interrupt failed');
      f.turn.resolve({ data: undefined });
      await tick();
      f.send({
        id: 'stale-idle',
        type: 'session.status',
        properties: { sessionID: 's', status: { type: 'idle' } },
      });
      f.send({ id: 'reconnected', type: 'server.connected', properties: {} });
      await tick();
      expect(await f.provider.getRuntimeState(1)).toMatchObject({
        runPhase: 'error',
        canInterrupt: true,
        lastError: expect.stringContaining('interrupt failed'),
      });
      await expect(
        f.provider.submitPrompt(1, 'unsafe replacement'),
      ).rejects.toThrow('has not confirmed');
      expect(f.client.session.prompt).toHaveBeenCalledTimes(1);
      f.client.session.abort.mockResolvedValue({ data: true });
      await f.provider.interrupt(1);
      expect(await f.provider.getRuntimeState(1)).toMatchObject({
        runPhase: 'idle',
        canInterrupt: false,
      });
      expect(f.server.close).not.toHaveBeenCalled();
    } finally {
      f.provider.onModuleDestroy();
    }
  });

  it('reports a running turn before cold initialization finishes and honors a stop during startup', async () => {
    const f = fixture();
    const startup = deferred<OpenCodeClient>();
    f.server.start.mockImplementation(() => startup.promise);
    const observed: unknown[] = [];
    f.provider.on('event', (event: ClaudeRuntimeEvent) => {
      if (event.type === 'run_state') observed.push({ ...event.payload });
    });
    try {
      const submitting = f.provider.submitPrompt(1, 'first');
      await tick();
      expect(observed).toContainEqual(expect.objectContaining({ sessionId: 1, runPhase: 'running', canInterrupt: true }));
      const stopping = f.provider.interrupt(1);
      await tick();
      startup.resolve(f.client as unknown as OpenCodeClient);
      await Promise.all([submitting, stopping]);
      expect(f.client.session.prompt).not.toHaveBeenCalled();
      expect(await f.provider.getRuntimeState(1)).toMatchObject({ runPhase: 'idle', canInterrupt: false });
    } finally {
      f.provider.onModuleDestroy();
    }
  });

  it('sends element prose and image bytes as native file parts in their original order', async () => {
    const f = fixture('s');
    try {
      const prompt = 'Align ❶ (image 1).';
      await f.provider.submitPrompt(1, prompt, undefined, [{ mediaType: 'image/jpeg', data: '/9j/image' }]);
      await tick();
      expect(f.client.session.prompt).toHaveBeenCalledWith(expect.objectContaining({ parts: [{ type: 'text', text: prompt }, { type: 'file', mime: 'image/jpeg', url: 'data:image/jpeg;base64,/9j/image' }] }), expect.anything());
    } finally { f.provider.onModuleDestroy(); }
  });

  it('passes the socket-mode MCP endpoint to OpenCode', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      ELEVENEX_DESKTOP_SOCKET: '/private/backend.sock',
      ELEVENEX_MCP_URL: 'http://127.0.0.1:43210/api/mcp',
    });
    const f = fixture('s');
    try {
      await f.provider.getHistory(1);
      expect(OpenCodeServer).toHaveBeenCalledWith(
        expect.objectContaining({
          config: {
            mcp: {
              elevenex: expect.objectContaining({
                url: 'http://127.0.0.1:43210/api/mcp',
                headers: { Authorization: 'Bearer evx_opencode_test' },
              }),
            },
          },
        }),
      );
    } finally {
      f.provider.onModuleDestroy();
      environment.restore();
    }
  });

  it('connects coding sessions to Elevenex and adds current-session instructions', async () => {
    const f = fixture('s');
    try {
      await f.provider.getHistory(1);
      expect(OpenCodeServer).toHaveBeenCalledWith(
        expect.objectContaining({
          config: {
            mcp: {
              elevenex: {
                type: 'remote',
                oauth: false,
                headers: { Authorization: 'Bearer evx_opencode_test' },
                url: expect.stringContaining('/api/mcp'),
              },
            },
          },
        }),
      );
      await f.provider.submitPrompt(1, 'Implement the task');
      expect(f.client.session.prompt).toHaveBeenCalledWith(
        expect.objectContaining({
          system: expect.stringContaining('get_current_session'),
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  // Regression: the idle timer only checked idleness when it was armed. A turn
  // the server started on its own afterwards (busy with no run of ours) was
  // killed when the timer fired.
  it('keeps a server busy with its own turn alive until it reports idle', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const f = fixture('s');
    const status = (type: 'busy' | 'idle') =>
      f.send({
        id: type,
        type: 'session.status',
        properties: { sessionID: 's', status: { type } },
      });
    try {
      await f.provider.getHistory(1);
      status('busy');
      await tick();

      jest.advanceTimersByTime(5 * 60_000);
      expect(f.server.close).not.toHaveBeenCalled();

      status('idle');
      await tick();
      jest.advanceTimersByTime(5 * 60_000 - 1);
      expect(f.server.close).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(f.server.close).toHaveBeenCalledTimes(1);
    } finally {
      f.provider.onModuleDestroy();
      jest.useRealTimers();
    }
  });
  it('drains prompts queued behind a native turn recovered after restart', async () => {
    const f = fixture('s');
    Object.assign(f.client.session, {
      status: async () => ({ data: { s: { type: 'busy' } } }),
    });
    try {
      await f.provider.getHistory(1);
      await f.provider.submitPrompt(1, 'queued behind recovered execution');
      expect(f.client.session.prompt).not.toHaveBeenCalled();
      f.send({
        id: 'idle',
        type: 'session.status',
        properties: { sessionID: 's', status: { type: 'idle' } },
      });
      await tick();
      expect(f.client.session.prompt).toHaveBeenCalledTimes(1);
      expect((await f.provider.getRuntimeState(1)).pendingPrompts).toEqual([]);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('does not report success after a native execution failure', async () => {
    const f = fixture();
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      f.send({
        id: 'error',
        type: 'session.error',
        properties: {
          sessionID: 's',
          error: {
            name: 'UnknownError',
            data: { message: 'Execution failed' },
          },
        },
      });
      await tick();
      f.turn.resolve({ data: undefined });
      await tick();
      expect(f.sessions.markCompletionUnreviewed).not.toHaveBeenCalled();
      expect((await f.provider.getRuntimeState(1)).runPhase).toBe('error');
      await f.provider.submitPrompt(1, 'retry');
      await tick();
      expect(f.client.session.prompt).toHaveBeenCalledTimes(2);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('coalesces stops and pauses prompts arriving while native abort is pending', async () => {
    const f = fixture();
    const aborted = deferred<{ data: boolean }>();
    f.client.session.abort.mockImplementation(() => aborted.promise);
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      const stopping = f.provider.interrupt(1);
      expect(f.provider.interrupt(1)).toBe(stopping);
      f.turn.resolve({ data: undefined });
      await tick();
      await f.provider.submitPrompt(1, 'arrived while stopping');
      expect(f.client.session.prompt).toHaveBeenCalledTimes(1);
      aborted.resolve({ data: true });
      await stopping;
      expect(await f.provider.getRuntimeState(1)).toMatchObject({
        queuePaused: true,
        pendingPrompts: [{ prompt: 'arrived while stopping' }],
      });
      expect(f.client.session.abort).toHaveBeenCalledTimes(1);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('takes a fresh completed snapshot when reconnect recovery overlaps turn completion', async () => {
    const f = fixture();
    const recovery = deferred<{ data: { info: Message; parts: Part[] }[] }>();
    f.client.session.messages.mockImplementationOnce(() => recovery.promise);
    try {
      await f.provider.submitPrompt(1, 'hello');
      await tick();
      f.send({ id: 'reconnect', type: 'server.connected', properties: {} });
      await tick();
      f.turn.resolve({ data: undefined });
      f.messages.push({
        info: {
          id: 'user',
          role: 'user',
          agent: 'build',
          time: { created: 1 },
        } as Message,
        parts: [
          {
            id: 'text',
            messageID: 'user',
            sessionID: 's',
            type: 'text',
            text: 'hello',
          },
        ],
      });
      recovery.resolve({ data: [] });
      await tick();
      expect(
        (await f.provider.getHistory(1)).map((item) => item.content),
      ).toEqual(['hello']);
      expect(f.client.session.messages).toHaveBeenCalledTimes(2);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it.each(['stop', 'clear', 'cancel'])(
    'accepts fresh prompts after %s leaves an empty queue',
    async (action) => {
      const f = fixture();
      try {
        await f.provider.submitPrompt(1, 'first');
        await tick();
        if (action !== 'stop') await f.provider.submitPrompt(1, 'queued');
        await f.provider.interrupt(1);
        if (action === 'clear') await f.provider.clearPendingPrompts(1);
        if (action === 'cancel') {
          const queued = (await f.provider.getRuntimeState(1))
            .pendingPrompts[0];
          await f.provider.cancelPendingPrompt(1, queued.id);
        }
        expect((await f.provider.getRuntimeState(1)).queuePaused).toBe(false);
        await f.provider.submitPrompt(1, 'fresh');
        await tick();
        expect(f.client.session.prompt).toHaveBeenCalledTimes(2);
        expect((await f.provider.getRuntimeState(1)).pendingPrompts).toEqual(
          [],
        );
      } finally {
        f.provider.onModuleDestroy();
      }
    },
  );
  it('forwards the current OpenCode tool lifecycle and excludes historical or foreign tool events', async () => {
    const startedAt = new Date();
    const capture = { startedAt: startedAt.toISOString() } as TurnChangeCapture;
    const changes = { begin: jest.fn(async () => capture), finish: jest.fn(async () => undefined),
      forSession: jest.fn(() => capture), openCodeTool: jest.fn() };
    const f = fixture('-1', changes);
    try {
      await f.provider.submitPrompt(1, 'modify files');
      await tick();
      const start = startedAt.getTime() + 1;
      const input = { filePath: '/tmp/repo/edit' };
      const tool = { id: 'part', type: 'tool' as const, sessionID: 's', messageID: 'message',
        callID: 'edit', tool: 'edit' };
      const send = (part: Part) => f.send({ id: part.id, type: 'message.part.updated', properties: { part } });
      send({ ...tool, state: { status: 'pending', input, raw: '' } });
      send({ ...tool, state: { status: 'running', input, time: { start: start - 100 } } });
      send({ ...tool, sessionID: 'other', state: { status: 'running', input, time: { start } } });
      send({ ...tool, state: { status: 'running', input, time: { start } } });
      const metadata = { filediff: { file: input.filePath, patch: '@@ -1 +1 @@\n-before\n+after' } };
      send({ ...tool, state: { status: 'completed', input, time: { start, end: start + 1 }, output: 'edited', title: 'edit', metadata } });
      await tick();
      const normalized = expect.objectContaining({ file_path: input.filePath });
      expect(changes.openCodeTool.mock.calls).toEqual([
        [capture, 'edit', 'Edit', 'edit', 'running', normalized, undefined, 'message'],
        [capture, 'edit', 'Edit', 'edit', 'completed', normalized, metadata, 'message'],
      ]);
    } finally {
      f.provider.onModuleDestroy();
    }
  });

  it('publishes recovered history and replaces stale live content without repeated history reads', async () => {
    const f = fixture();
    const emitted: ClaudeRuntimeEvent[] = [];
    f.provider.on('event', (event: ClaudeRuntimeEvent) => emitted.push(event));
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      const info: Message = {
        id: 'm',
        sessionID: 's',
        role: 'user',
        agent: 'build',
        model: { providerID: 'test', modelID: 'model' },
        time: { created: 1 },
      };
      const part: Part = {
        id: 'p',
        sessionID: 's',
        messageID: 'm',
        type: 'text',
        text: 'before disconnect',
      };
      f.send({ id: 'm', type: 'message.updated', properties: { info } });
      f.send({ id: 'p', type: 'message.part.updated', properties: { part } });
      await tick();
      f.messages.push({
        info,
        parts: [{ ...part, text: 'recovered full content' }],
      });
      f.send({ id: 'reconnect', type: 'server.connected', properties: {} });
      await tick();
      const recovered = emitted
        .filter((event) => event.type === 'history_snapshot')
        .at(-1);
      expect(recovered?.payload.history).toMatchObject([
        { content: 'recovered full content' },
      ]);
      expect((await f.provider.getRuntimeState(1)).liveItems[0].content).toBe(
        'recovered full content',
      );
      const reads = f.client.session.messages.mock.calls.length;
      await Promise.all([
        f.provider.getHistory(1),
        f.provider.getSnapshot(1),
        f.provider.getHistory(1),
      ]);
      expect(f.client.session.messages).toHaveBeenCalledTimes(reads);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('emits bounded deltas after metadata publishes a single baseline for an early text part', async () => {
    const f = fixture();
    const emitted: ClaudeRuntimeEvent[] = [];
    f.provider.on('event', (event: ClaudeRuntimeEvent) => emitted.push(event));
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      f.send({
        id: 'p',
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'p',
            sessionID: 's',
            messageID: 'm',
            type: 'text',
            text: '',
          },
        },
      });
      f.send({ id: 'early', type: 'message.part.delta',
        properties: { sessionID: 's', messageID: 'm', partID: 'p', field: 'text', delta: 'Before metadata. ' } });
      await tick();
      expect(emitted.filter(event => event.type === 'message_start' || event.type === 'message_delta')).toEqual([]);
      f.send({ id: 'm', type: 'message.updated', properties: { info: {
        id: 'm', sessionID: 's', role: 'user', agent: 'build',
        model: { providerID: 'test', modelID: 'model' }, time: { created: 1 },
      } } });
      for (let index = 0; index < 50; index++)
        f.send({
          id: `d${index}`,
          type: 'message.part.delta',
          properties: {
            sessionID: 's',
            messageID: 'm',
            partID: 'p',
            field: 'text',
            delta: 'token',
          },
        });
      await tick();
      expect(
        emitted.filter((event) => event.type === 'message_start'),
      ).toMatchObject([{ payload: { item: { id: 'p', kind: 'user', content: 'Before metadata. ' } } }]);
      expect(emitted.filter((event) => event.type === 'message_delta')).toEqual(
        Array.from({ length: 50 }, () => ({
          type: 'message_delta',
          payload: { sessionId: 1, itemId: 'p', delta: 'token' },
        })),
      );
      expect((await f.provider.getRuntimeState(1)).liveItems[0].content).toBe(
        'Before metadata. ' + 'token'.repeat(50),
      );
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('follows native v1 plan_exit through its synthetic user message', async () => {
    const f = fixture();
    try {
      await f.provider.setPlanMode(1, true);
      await f.provider.submitPrompt(1, 'plan');
      await tick();
      expect(f.client.session.prompt.mock.calls[0][0]).toMatchObject({
        agent: 'plan',
      });
      f.send({
        id: 'plan-exit',
        type: 'message.updated',
        properties: {
          info: {
            id: 'synthetic',
            sessionID: 's',
            role: 'user',
            agent: 'build',
            time: { created: 1 },
          } as Message,
        },
      });
      await tick();
      expect((await f.provider.getRuntimeState(1)).planMode).toBe(false);
      expect(f.sessions.updatePlanMode).toHaveBeenLastCalledWith(1, false);
      f.turn.resolve({ data: undefined });
      await tick();
      await f.provider.submitPrompt(1, 'implement');
      await tick();
      expect(f.client.session.prompt.mock.calls[1][0]).toMatchObject({
        agent: 'build',
      });
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('routes nested approvals and questions even when creation events were missed', async () => {
    const f = fixture();
    Object.assign(f.client.session, {
      get: jest.fn(async ({ sessionID }: { sessionID: string }) => ({
        data: {
          id: sessionID,
          parentID:
            sessionID === 'grandchild'
              ? 'child'
              : sessionID === 'child'
                ? 's'
                : undefined,
          title: sessionID,
          time: { created: 1 },
        },
      })),
    });
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      f.send({
        id: 'nested',
        type: 'permission.asked',
        properties: {
          id: 'nested',
          sessionID: 'grandchild',
          permission: 'read',
          patterns: [],
          metadata: {},
          always: [],
        },
      });
      f.send({
        id: 'form',
        type: 'question.asked',
        properties: {
          id: 'form',
          sessionID: 'grandchild',
          questions: [
            {
              question: 'Continue?',
              header: 'Next',
              options: [{ label: 'Yes', description: 'Continue' }],
            },
          ],
        },
      });
      await tick();
      const state = await f.provider.getRuntimeState(1);
      expect(state.pendingPermissionRequest?.requestId).toBe('nested');
      expect(state.pendingUserInputRequest?.requestId).toBe('form');
      expect(state.subagents.map((agent) => agent.agentId)).toEqual([
        'child',
        'grandchild',
      ]);
      await f.provider.approvePermission(1, 'nested');
      const info: Message = { id: 'child-message', sessionID: 'grandchild', role: 'user',
        agent: 'build', model: { providerID: 'test', modelID: 'model' }, time: { created: 1 } };
      const part: Part = { id: 'child-part', sessionID: 'grandchild', messageID: info.id, type: 'text', text: 'First' };
      f.messages.push(
        { info, parts: [part] },
        { info, parts: [{ ...part, text: 'Complete' }] },
        { info: { ...info, sessionID: 'foreign' }, parts: [{ ...part, id: 'foreign-part', text: 'Wrong transcript' }] },
      );
      expect((await f.provider.getSubagentHistory(1, 'grandchild')).history).toMatchObject([
        { id: part.id, kind: 'user', content: 'Complete' },
      ]);
      expect(f.client.session.messages).toHaveBeenCalledWith({
        sessionID: 'grandchild',
      }, { signal: expect.any(AbortSignal) });
      f.client.session.messages.mockClear();
      expect(await f.provider.getSubagentHistory(1, 'grandchild', { paged: true })).toMatchObject({
        history: [{ id: part.id, content: 'Complete' }], nextNativePage: 'older',
      });
      expect(f.client.childHistory).toHaveBeenCalledWith('grandchild', undefined, expect.any(AbortSignal));
      expect(f.client.session.messages).not.toHaveBeenCalled();
      await expect(
        f.provider.getSubagentHistory(1, 'foreign'),
      ).rejects.toThrow();
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('omits the generated child opening only from paged reads that reach it', async () => {
    const f = fixture();
    Object.assign(f.client.session, {
      get: jest.fn(async ({ sessionID }: { sessionID: string }) => ({
        data: {
          id: sessionID,
          parentID: sessionID === 'ses_child' ? 's' : undefined,
          title: sessionID,
          time: { created: 1 },
        },
      })),
    });
    try {
      await f.provider.submitPrompt(1, 'delegate');
      await tick();
      // The child becomes known from its own activity; the parent's call supplies its assignment.
      f.send({
        id: 'child-created',
        type: 'session.created',
        properties: {
          sessionID: 'ses_child',
          info: {
            id: 'ses_child',
            parentID: 's',
            title: 'Sum',
            projectID: 'p',
            slug: 'sum',
            directory: '/repo',
            version: '2',
            time: { created: 1, updated: 1 },
          },
        },
      });
      const parentStep: Message = {
        id: 'parent-step',
        sessionID: 's',
        role: 'assistant',
        parentID: '',
        modelID: 'model',
        providerID: 'test',
        agent: 'build',
        mode: 'build',
        path: { cwd: '/repo', root: '/repo' },
        cost: 0,
        time: { created: 2 },
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      };
      f.send({
        id: 'parent-step',
        type: 'message.updated',
        properties: { sessionID: 's', info: parentStep },
      });
      f.send({
        id: 'delegate',
        type: 'message.part.updated',
        properties: {
          sessionID: 's',
          time: 2,
          part: {
            id: 'delegate',
            sessionID: 's',
            messageID: 'parent-step',
            type: 'tool',
            tool: 'subagent',
            callID: 'delegate',
            state: {
              status: 'running',
              input: {
                agent: 'general',
                description: 'Sum',
                prompt: 'Add 17 and 26.',
              },
              metadata: { sessionID: 'ses_child' },
              time: { start: 2 },
            },
          },
        },
      });
      await tick();
      expect((await f.provider.getRuntimeState(1)).subagents).toMatchObject([
        { agentId: 'ses_child', prompt: 'Add 17 and 26.' },
      ]);
      const info: Message = {
        id: 'opening',
        sessionID: 'ses_child',
        role: 'user',
        agent: 'general',
        model: { providerID: 'test', modelID: 'model' },
        time: { created: 3 },
      };
      f.messages.push(
        {
          info,
          parts: [
            {
              id: 'opening:text',
              sessionID: 'ses_child',
              messageID: 'opening',
              type: 'text',
              text: 'You are a subagent spawned by another session.\nAdd 17 and 26.',
            },
          ],
        },
        {
          info: {
            ...parentStep,
            id: 'answer',
            sessionID: 'ses_child',
            time: { created: 4 },
          },
          parts: [
            {
              id: 'answer:text',
              sessionID: 'ses_child',
              messageID: 'answer',
              type: 'text',
              text: '43',
            },
          ],
        },
      );
      const ids = async (options?: { paged: true }) =>
        (
          await f.provider.getSubagentHistory(1, 'ses_child', options)
        ).history.map((item) => item.id);
      f.client.childHistory.mockResolvedValueOnce({ messages: f.messages });
      const latest = await f.provider.getSubagentHistory(1, 'ses_child', { paged: true });
      expect(latest.history.map(item => item.id)).toEqual(['answer:text']);
      expect(latest.subagent.model).toBe('test/model');
      // A page with older history pending does not hold the opening; complete snapshots stay verbatim.
      await expect(ids({ paged: true })).resolves.toEqual([
        'opening:text',
        'answer:text',
      ]);
      await expect(ids()).resolves.toEqual(['opening:text', 'answer:text']);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('streams stable parts, resumes history, and completes a turn without duplicates', async () => {
    const f = fixture();
    try {
      await f.provider.submitPrompt(1, 'hello');
      await tick();
      expect(f.sessions.updateOpenCodeSessionId).toHaveBeenCalledWith(1, 's');
      const info = {
        id: 'm',
        sessionID: 's',
        role: 'assistant',
        time: { created: 1 },
        agent: 'build',
        modelID: 'model',
        providerID: 'test',
        tokens: { input: 10, output: 2, cache: { read: 5, write: 0 } },
      } as Message;
      const part: Part = {
        id: 'p',
        sessionID: 's',
        messageID: 'm',
        type: 'text',
        text: 'Hi',
      };
      f.send({
        id: 'message',
        type: 'message.updated',
        properties: { sessionID: 's', info },
      });
      f.send({
        id: 'part',
        type: 'message.part.updated',
        properties: { sessionID: 's', part, time: 1 },
      });
      f.send({
        id: 'delta',
        type: 'message.part.delta',
        properties: {
          sessionID: 's',
          messageID: 'm',
          partID: 'p',
          field: 'text',
          delta: ' there',
        },
      });
      await tick();
      expect((await f.provider.getRuntimeState(1)).liveItems).toEqual([
        expect.objectContaining({ id: 'p', content: 'Hi there' }),
      ]);
      f.messages.push({ info, parts: [{ ...part, text: 'Hi there' }] });
      f.turn.resolve({ data: undefined });
      await tick();
      await tick();
      expect(
        (await f.provider.getSnapshot(1)).history.map((item) => item.content),
      ).toEqual(['Hi there']);
      const snapshot = await f.provider.getSnapshot(1);
      expect(snapshot.canInterrupt).toBe(false);
      expect(snapshot.contextUsage).toMatchObject({
        model: 'test/model',
        totalTokens: 17,
      });
      expect(f.sessions.markCompletionUnreviewed).toHaveBeenCalledTimes(1);
      expect(f.client.session.children).not.toHaveBeenCalled();
      expect(f.client.permission.list).not.toHaveBeenCalled();
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('confirms a tracked prompt from its first native message, long before the turn returns', async () => {
    const f = fixture();
    try {
      const dispatched = jest.fn(), accepted = jest.fn();
      let returned = false;
      const sent = f.provider.submitPrompt(1, 'Long task', undefined, undefined, {
        waitForCompletion: false, beforeDispatch: dispatched, onAccepted: accepted,
      }).then(() => { returned = true; });
      for (let i = 0; i < 20 && !f.client.session.prompt.mock.calls.length; i++) await tick();
      expect(dispatched).toHaveBeenCalledTimes(1);
      expect(returned).toBe(false);
      f.send({
        type: 'message.updated',
        properties: { info: { id: 'msg-user', sessionID: 's', role: 'user', time: { created: 1 }, agent: 'build', model: { providerID: 'test', modelID: 'model' } } },
      } as never);
      await sent;
      expect(accepted).toHaveBeenCalledTimes(1);
      expect(accepted).toHaveBeenCalledWith('running');
      expect((await f.provider.getRuntimeState(1)).runPhase).toBe('running');
      f.turn.resolve({ data: undefined });
      await tick();
      await tick();
      expect(accepted).toHaveBeenCalledTimes(1);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it.each(['legacy without steering', 'v1', 'v2'] as const)(
    'uses the available follow-up delivery on OpenCode %s',
    async (version) => {
      const f = fixture();
      const steerPrompt = jest.fn().mockResolvedValue(undefined);
      if (version !== 'legacy without steering')
        Object.assign(f.client, { steerPrompt });
      try {
        await f.provider.submitPrompt(1, 'Initial assignment');
        await tick();
        await f.provider.submitPrompt(1, 'Later', undefined, undefined, { human: true, queue: true });
        const accepted = jest.fn();
        await f.provider.submitPrompt(1, 'Focus on the failing test', undefined, undefined, {
          preferSteering: true,
          onAccepted: accepted,
        });
        if (version !== 'legacy without steering') {
          expect(steerPrompt).toHaveBeenCalledWith(
            's', 'Focus on the failing test', expect.any(Object), { signal: expect.any(AbortSignal) },
          );
          expect(accepted).toHaveBeenCalledWith('steered');
          expect((await f.provider.getRuntimeState(1)).pendingPrompts).toMatchObject([{ prompt: 'Later' }]);
        } else {
          expect(accepted).toHaveBeenCalledWith('queued');
          expect((await f.provider.getRuntimeState(1)).pendingPrompts)
            .toMatchObject([{ prompt: 'Later' }, { prompt: 'Focus on the failing test' }]);
        }
        expect(f.client.session.prompt).toHaveBeenCalledTimes(1);
        expect(f.client.session.abort).not.toHaveBeenCalled();
      } finally {
        f.provider.onModuleDestroy();
      }
    },
  );

  it('keeps native commands queued rather than steering their raw text', async () => {
    const f = fixture();
    const steerPrompt = jest.fn();
    Object.assign(f.client, { steerPrompt });
    try {
      await f.provider.submitPrompt(1, 'Initial assignment');
      await tick();
      await f.provider.submitPrompt(1, '/review the files', undefined, undefined, { preferSteering: true });
      const [command] = (await f.provider.getRuntimeState(1)).pendingPrompts;
      await expect(f.provider.steerPendingPrompt(1, command.id)).rejects.toThrow('next turn');
      expect(steerPrompt).not.toHaveBeenCalled();
      expect((await f.provider.getRuntimeState(1)).pendingPrompts).toEqual([command]);
    } finally { f.provider.onModuleDestroy(); }
  });

  it('keeps the OpenCode v1 turn active until the async steer reaches native history', async () => {
    const f = fixture();
    let recorded = false;
    const receipt = jest.fn(async () => recorded);
    Object.assign(f.client, { steerPrompt: jest.fn(async () => receipt) });
    try {
      await f.provider.submitPrompt(1, 'Initial assignment');
      await tick();
      await f.provider.submitPrompt(1, 'Redirect', undefined, undefined, { preferSteering: true });
      f.turn.resolve({ data: undefined });
      await tick();
      expect(receipt).toHaveBeenCalled();
      expect(f.sessions.markCompletionUnreviewed).not.toHaveBeenCalled();
      expect((await f.provider.getRuntimeState(1)).runPhase).toBe('running');

      recorded = true;
      const completed = deferred<void>();
      f.sessions.markCompletionUnreviewed.mockImplementationOnce(async () => completed.resolve());
      await completed.promise;
      expect(f.client.session.abort).not.toHaveBeenCalled();
    } finally {
      f.provider.onModuleDestroy();
    }
  });

  it('queues prompts, pauses on interruption, and preserves the pending queue', async () => {
    const f = fixture();
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      await f.provider.submitPrompt(1, 'second');
      expect(f.client.session.prompt).toHaveBeenCalledTimes(1);
      await f.provider.interrupt(1);
      const state = await f.provider.getRuntimeState(1);
      expect(state.queuePaused).toBe(true);
      expect(state.pendingPrompts[0].prompt).toBe('second');
      expect(f.sessions.markCompletionUnreviewed).not.toHaveBeenCalled();
      await f.provider.clearPendingPrompts(1);
      expect((await f.provider.getRuntimeState(1)).pendingPrompts).toEqual([]);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('handles several pending approvals and refuses another session’s requests', async () => {
    const f = fixture();
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      for (const id of ['a', 'b'])
        f.send({
          id,
          type: 'permission.asked',
          properties: {
            id,
            sessionID: 's',
            permission: 'bash',
            patterns: ['git status'],
            metadata: {},
            always: [],
          },
        });
      f.send({
        id: 'foreign',
        type: 'permission.asked',
        properties: {
          id: 'foreign',
          sessionID: 'other',
          permission: 'bash',
          patterns: [],
          metadata: {},
          always: [],
        },
      });
      await tick();
      expect(
        (await f.provider.getRuntimeState(1)).pendingPermissionRequest
          ?.requestId,
      ).toBe('a');
      await expect(f.provider.approvePermission(1, 'foreign')).rejects.toThrow(
        'no longer pending',
      );
      await f.provider.approvePermission(1, 'a', true);
      expect(f.client.permission.reply).toHaveBeenCalledWith({
        requestID: 'a',
        reply: 'always',
      });
      expect(
        (await f.provider.getRuntimeState(1)).pendingPermissionRequest
          ?.requestId,
      ).toBe('b');
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('coalesces concurrent startup and releases its server during cleanup', async () => {
    const f = fixture();
    await Promise.all([
      f.provider.getAutocompleteItems(1),
      f.provider.getAutocompleteItems(1),
    ]);
    expect(OpenCodeServer).toHaveBeenCalledTimes(1);
    await f.provider.cleanupSession(1);
    expect(f.server.close).toHaveBeenCalledTimes(1);
    f.provider.onModuleDestroy();
  });
  it('uses native v2 history-only rewind without invoking per-message deletion', async () => {
    const f = fixture();
    const rewindHistory = jest.fn(async () => {});
    Object.assign(f.client, { rewindHistory });
    await f.provider.submitPrompt(1, 'hello');
    await tick();
    f.messages.push({
      info: { id: 'm', role: 'user', time: { created: 1 } } as Message,
      parts: [
        {
          id: 'p',
          messageID: 'm',
          sessionID: 's',
          type: 'text',
          text: 'hello',
        },
      ],
    });
    f.turn.resolve({ data: undefined });
    await tick();
    await tick();
    try {
      await f.provider.rewindConversation(1, 'p');
      expect(rewindHistory).toHaveBeenCalledWith('s', 'm');
      expect(f.client.session.deleteMessage).not.toHaveBeenCalled();
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('switches a V1 edit to a validated native prefix without deleting source messages', async () => {
    const f = fixture();
    await f.provider.submitPrompt(1, 'hello');
    await tick();
    f.messages.push({
      info: { id: 'm', role: 'user', time: { created: 1 } } as Message,
      parts: [{ id: 'p', messageID: 'm', sessionID: 's', type: 'text', text: 'hello' }],
    }, {
      info: { id: 'a', role: 'assistant', time: { created: 2 } } as Message,
      parts: [{ id: 'reply', messageID: 'a', sessionID: 's', type: 'text', text: 'hello back' }],
    });
    f.turn.resolve({ data: undefined });
    await tick();
    await tick();
    try {
      await expect(f.provider.rewindConversation(1, 'reply')).rejects.toThrow('Only user messages');
      expect(f.client.session.fork).not.toHaveBeenCalled();
      // An incompatible fork implementation cannot replace the source.
      await expect(f.provider.rewindConversation(1, 'p')).rejects.toThrow('requested conversation prefix');
      expect(f.client.session.delete).toHaveBeenCalledWith({ sessionID: 'forked' });
      f.client.session.messages.mockResolvedValueOnce({ data: [] });
      await expect(f.provider.rewindConversation(1, 'p')).resolves.toEqual([]);
      expect(f.client.session.fork).toHaveBeenCalledWith({ sessionID: 's', messageID: 'm' });
      expect((await f.provider.getRuntimeState(1, { initialize: false })).claudeSessionId).toBe('forked');
      expect(f.client.session.deleteMessage).not.toHaveBeenCalled();
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('interrupts a session being created without dispatching a late prompt', async () => {
    const f = fixture();
    const creating = deferred<{ data: { id: string } }>();
    f.client.session.create.mockImplementation(() => creating.promise);
    try {
      await f.provider.submitPrompt(1, 'first');
      await tick();
      const interruption = f.provider.interrupt(1);
      await tick();
      creating.resolve({ data: { id: 's' } });
      await interruption;
      expect(f.client.session.prompt).not.toHaveBeenCalled();
      const snapshot = await f.provider.getSnapshot(1);
      expect(snapshot.canInterrupt).toBe(false);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('loads project-specific models and preserves the configured default primary agent', async () => {
    const f = fixture();
    Object.assign(f.client.provider, {
      list: async () => ({
        data: {
          connected: ['local'],
          all: [
            {
              id: 'local',
              name: 'Local',
              models: {
                vision: {
                  id: 'vision',
                  name: 'Vision',
                  status: 'active',
                  variants: { custom: {} },
                  capabilities: { input: { image: true } },
                  limit: { context: 10000 },
                },
              },
            },
          ],
        },
      }),
    });
    Object.assign(f.client.config, {
      get: async () => ({ data: { model: 'local/vision' } }),
    });
    Object.assign(f.client, {
      resources: async () => ({
        defaultAgent: 'reviewer',
        agents: [{ id: 'reviewer', name: 'Reviewer', primary: true }],
        skills: [{ id: 'skill', name: 'review' }],
      }),
    });
    try {
      await f.provider.submitPrompt(1, 'hello');
      await tick();
      expect(f.client.session.prompt).toHaveBeenCalledWith(
        expect.objectContaining({
          model: { providerID: 'local', modelID: 'vision' },
          agent: 'reviewer',
        }),
        expect.anything(),
      );
      expect((await f.provider.getRuntimeState(1)).availableModels).toEqual([
        expect.objectContaining({
          id: 'local/vision',
          reasoningEfforts: ['custom'],
        }),
      ]);
      expect(
        (await f.provider.getAutocompleteItems(1)).map((item) => item.label),
      ).toEqual(['agent Reviewer', 'review']);
    } finally {
      f.provider.onModuleDestroy();
    }
  });
  it('recovers pending subagent approvals from native snapshots', async () => {
    const f = fixture();
    Object.assign(f.client.session, {
      children: async () => ({
        data: [{ id: 'child', title: 'Explorer', time: { created: 1 } }],
      }),
    });
    Object.assign(f.client.permission, {
      list: async () => ({
        data: [
          {
            id: 'approval',
            sessionID: 'child',
            permission: 'read',
            patterns: [],
            metadata: {},
            always: [],
          },
        ],
      }),
    });
    try {
      await f.provider.submitPrompt(1, 'hello');
      await tick();
      await f.provider.getHistory(1);
      expect(
        (await f.provider.getRuntimeState(1)).pendingPermissionRequest
          ?.requestId,
      ).toBe('approval');
      await f.provider.approvePermission(1, 'approval');
      expect(f.client.permission.reply).toHaveBeenCalledWith({
        requestID: 'approval',
        reply: 'once',
      });
    } finally {
      f.provider.onModuleDestroy();
    }
  });
});
