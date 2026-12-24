import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import { promises as fs } from 'fs';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { PiRuntimeService } from './pi-runtime.service.js';
import { PiSessionRuntime } from './pi-session-runtime.js';
import type { PiSessionRuntimeEvent } from './pi-runtime.types.js';
import { buildAugmentedEnvAsync } from '../config/system-paths.js';
import type { TurnChangesService } from '../agent-runtime/turn-changes.service.js';
import {
  candidatePiAgentTurn, PI_AGENT_TURN_MARKER, sessionAgentPrompt, splitSessionAgentPrompt,
} from '../sessions/session-agent-message.js';

jest.mock('../session-title/session-title.service.js', () => ({
  SessionTitleService: jest.fn(),
}));
jest.mock('../sessions/sessions.service.js', () => ({ SessionsService: class SessionsService {} }));

jest.mock('child_process', () => ({
  execFile: jest.fn(),
  spawn: jest.fn(),
}));

jest.mock('../config/system-paths.js', () => ({
  buildAugmentedEnvAsync: jest.fn(async () => ({ PATH: '/mock/bin' })),
  findBinary: jest.fn(() => null),
  findBinaryAsync: jest.fn(async () => null),
  buildSpawnCommand: jest.fn((command: string) => ({ command, shell: false })),
}));

class MockWritable extends EventEmitter {
  writable = true;
  readonly writes: string[] = [];
  private nextWrite?: (chunk: string) => void;

  write(chunk: string): boolean {
    this.writes.push(chunk);
    this.nextWrite?.(chunk);
    return true;
  }

  onWrite(handler: (chunk: string) => void): void {
    this.nextWrite = handler;
  }
}

type MockPiProcess = EventEmitter & {
  stdin: MockWritable;
  stdout: EventEmitter;
  stderr: EventEmitter;
  exitCode: number | null;
  killed: boolean;
  pid: number;
  kill: jest.Mock;
};

const mockSpawn = jest.mocked(spawn);
const mockBuildAugmentedEnv = jest.mocked(buildAugmentedEnvAsync);

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

/**
 * Emits a raw RPC event into the service the same way a live pi process
 * would, without going through a spawned runtime.
 */
function emitPiEvent(
  service: PiRuntimeService,
  sessionId: number,
  event: PiSessionRuntimeEvent,
): void {
  (
    service as unknown as {
      handlePiEvent(sessionId: number, event: PiSessionRuntimeEvent): void;
    }
  ).handlePiEvent(sessionId, event);
}

function createPiProcess(
  sessionFile: string,
  options?: {
    entries?: Record<string, unknown>[];
    holdPrompts?: boolean;
    onSteer?: () => void;
    commands?: { name: string; source: string; description?: string }[];
  },
): MockPiProcess {
  const child = new EventEmitter() as MockPiProcess;
  child.stdin = new MockWritable();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.pid = 1000 + Math.floor(Math.random() * 1000);
  child.kill = jest.fn(() => {
    child.killed = true;
    child.exitCode = 0;
    child.emit('exit', 0, null);
    return true;
  });
  // Emit readiness after startup actually attaches its stdout listener.
  child.stdout.on('newListener', (event) => {
    if (event === 'data')
      void Promise.resolve().then(() =>
        child.stdout.emit(
          'data',
          Buffer.from(
            '{"type":"extension_ui_request","statusKey":"elevenex_agent_ready","statusText":"ready"}\n',
          ),
        ),
      );
  });
  child.stdin.onWrite((chunk) => {
    const command = JSON.parse(chunk.trim()) as { id: string; type: string; streamingBehavior?: string };
    if (command.type === 'get_state') {
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            type: 'response',
            id: command.id,
            command: 'get_state',
            success: true,
            data: {
              sessionFile,
              model: { provider: 'anthropic', id: 'claude-sonnet' },
            },
          }) + '\n',
        ),
      );
      return;
    }
    if (command.type === 'get_entries') {
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            type: 'response',
            id: command.id,
            command: 'get_entries',
            success: true,
            data: { entries: options?.entries ?? [] },
          }) + '\n',
        ),
      );
      return;
    }
    if (command.type === 'get_commands') {
      child.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'response', id: command.id, command: command.type, success: true,
        data: { commands: options?.commands ?? [] },
      }) + '\n'));
      return;
    }
    if (command.type === 'get_available_models') {
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            type: 'response',
            id: command.id,
            command: 'get_available_models',
            success: true,
            data: { models: [] },
          }) + '\n',
        ),
      );
      return;
    }
    if (command.type === 'prompt') {
      if (command.streamingBehavior === 'steer') options?.onSteer?.();
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            type: 'response',
            id: command.id,
            command: 'prompt',
            success: true,
          }) + '\n',
        ),
      );
      if (!options?.holdPrompts) child.stdout.emit('data', Buffer.from('{"type":"agent_end"}\n'));
      return;
    }
    child.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          type: 'response',
          id: command.id,
          command: command.type,
          success: true,
        }) + '\n',
      ),
    );
  });
  return child;
}

function createService(options?: {
  idleMs?: string;
  idleCap?: string;
  piSessionPath?: string;
  piVersion?: string;
  turnChanges?: Pick<TurnChangesService, 'begin' | 'finish' | 'cancelSession'>;
}) {
  if (options?.idleMs) process.env.PI_RUNTIME_IDLE_MS = options.idleMs;
  if (options?.idleCap) process.env.PI_RUNTIME_IDLE_CAP = options.idleCap;
  let piSessionPath = options?.piSessionPath ?? '-1';
  const sessions = {
    findOne: jest.fn(async (sessionId: number) => ({
      id: sessionId,
      worktreePath: `/repo/session-${sessionId}`,
      piSessionPath,
    })),
    updateStatus: jest.fn(async () => undefined),
    markCompletionUnreviewed: jest.fn(async () => undefined),
    updatePiSessionPath: jest.fn(async (_sessionId: number, path: string) => {
      piSessionPath = path;
    }),
    replaceEditedConversation: jest.fn((_id: number, _provider: string, _previous: string, path: string, _before: number | string | undefined) => {
      piSessionPath = path;
    }),
  };
  const auth = {
    on: jest.fn(),
    getStatus: jest.fn(async () => ({
      isAuthenticating: false,
      output: [],
      installed: true,
      // The default fake implements the legacy agent_end-only RPC lifecycle.
      version: options?.piVersion ?? '0.79.10',
      authenticated: true,
      authMethod: 'api_key',
      authPath: '/Users/test/.pi/agent/auth.json',
      modelsPath: '/Users/test/.pi/agent/models.json',
    })),
  };
  const tokens = { ensureToken: jest.fn().mockResolvedValue('evx_pi_test') };
  return {
    service: new PiRuntimeService(
      sessions as never,
      auth as never,
      { updateRuntimeActivity: () => {} } as never,
      {
        generate: () => Promise.resolve(null),
        isAutoGeneratedName: () => false,
      } as never,
      {
        getAgentProviderDefaults: () => ({
          model: null,
          reasoningEffort: null,
        }),
      } as never,
      tokens as never,
      options?.turnChanges as never,
    ),
    sessions,
    tokens,
  };
}

describe('PiRuntimeService lifecycle', () => {
  it('projects native-confirmed Pi steering races in live and saved history', async () => {
    const { service, sessions } = createService();
    const directory = await mkdtemp(join(tmpdir(), 'elevenex-pi-turn-'));
    const path = join(directory, 'pi.jsonl');
    const id = '12345678-4444-4444-8444-123456789abc';
    const prompt = candidatePiAgentTurn(sessionAgentPrompt('Review the fix.', { sessionId: 7 }, 'message'), id);
    const message = { role: 'user', timestamp: 100, content: [{ type: 'text', text: prompt }] };
    const liveMessage = () => ({ type: 'message_end', message });
    const boundary = (content?: string) => splitSessionAgentPrompt(content ?? '').sender?.startsTurn;
    try {
      sessions.findOne.mockResolvedValue({ ...await sessions.findOne(1), piSessionPath: path });
      await writeFile(path, [
        { type: 'session', id: 'pi-session' },
        { type: 'message', id: 'steered', parentId: null, message },
        { type: 'custom', id: 'marker', parentId: 'steered', customType: PI_AGENT_TURN_MARKER, data: id },
        { type: 'message', id: 'started', parentId: 'marker', message: { ...message, timestamp: 200 } },
      ].map(entry => JSON.stringify(entry)).join('\n'));
      emitPiEvent(service, 1, liveMessage());
      (service as any).handleExtensionUiRequest(1, { method: 'setStatus', statusKey: PI_AGENT_TURN_MARKER, statusText: id });
      emitPiEvent(service, 1, { type: 'message_end', message: { ...message, timestamp: 200 } });
      expect((await service.getRuntimeState(1)).liveItems.map(item => boundary(item.content))).toEqual([undefined, true]);
      expect((await service.getHistory(1)).map(item => boundary(item.content))).toEqual([undefined, true]);
    } finally {
      await service.onModuleDestroy();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])('waits for native settlement and preserves the final outcome (retry succeeds: %s)', async recovers => {
    jest.useRealTimers();
    const { service, sessions } = createService({ piVersion: '1.7.0' });
    const child = createPiProcess('/tmp/pi-settled.jsonl', { holdPrompts: true });
    mockSpawn.mockReturnValue(child as never);
    try {
      await service.submitPrompt(1, 'Check the outcome', undefined, undefined, { waitForCompletion: false });
      const failed = { role: 'assistant', timestamp: 100, content: [], stopReason: 'error', errorMessage: 'Model rejected the tool schema.' };
      emitPiEvent(service, 1, { type: 'message_end', message: failed });
      emitPiEvent(service, 1, { type: 'agent_end', messages: [failed], willRetry: recovers });
      expect((await service.getRuntimeState(1)).runPhase).toBe('running');
      expect(sessions.markCompletionUnreviewed).not.toHaveBeenCalled();
      if (recovers) {
        emitPiEvent(service, 1, { type: 'agent_start' });
        const reply = { role: 'assistant', timestamp: 101, content: [{ type: 'text', text: 'Ready' }], stopReason: 'stop' };
        emitPiEvent(service, 1, { type: 'message_end', message: reply });
        emitPiEvent(service, 1, { type: 'agent_end', messages: [reply], willRetry: false });
      }
      emitPiEvent(service, 1, { type: 'agent_settled', aborted: false });
      await new Promise(resolve => setImmediate(resolve));
      expect(await service.getRuntimeState(1)).toMatchObject({
        runPhase: recovers ? 'idle' : 'error', lastError: recovers ? null : failed.errorMessage,
      });
      expect(sessions.markCompletionUnreviewed).toHaveBeenCalledTimes(recovers ? 1 : 0);
    } finally { await service.onModuleDestroy(); }
  });
  it('shows the readable message of a structured provider rejection in the transcript and run error', async () => {
    jest.useRealTimers();
    const { service } = createService({ piVersion: '1.7.0' });
    mockSpawn.mockReturnValue(createPiProcess('/tmp/pi-rejected.jsonl', { holdPrompts: true }) as never);
    try {
      await service.submitPrompt(1, 'Reply', undefined, undefined, { waitForCompletion: false });
      const failed = { role: 'assistant', timestamp: 100, content: [], stopReason: 'error',
        errorMessage: 'OpenAI API error (400): {"type":"invalid_request_error","code":"model_not_found","message":"The model is not available."}' };
      emitPiEvent(service, 1, { type: 'message_end', message: failed });
      emitPiEvent(service, 1, { type: 'agent_end', messages: [failed], willRetry: false });
      emitPiEvent(service, 1, { type: 'agent_settled', aborted: false });
      await new Promise(resolve => setImmediate(resolve));
      const state = await service.getRuntimeState(1);
      const readable = 'OpenAI API error (400): The model is not available.';
      expect(state).toMatchObject({ runPhase: 'error', lastError: readable });
      expect(state.liveItems.filter(item => item.kind === 'error').map(item => item.content)).toEqual([readable]);
    } finally { await service.onModuleDestroy(); }
  });
  it('applies the saved delegation model and effort before delivering the first prompt', async () => {
    const { service, sessions } = createService();
    const selection = {
      ...await sessions.findOne(1),
      agentSelection: { provider: 'pi', model: 'anthropic/claude-sonnet', reasoningEffort: 'high' },
    };
    sessions.findOne.mockResolvedValue(selection);
    const child = createPiProcess('/tmp/pi-delegated-selection.jsonl');
    mockSpawn.mockReturnValue(child as never);
    try {
      const receipt = jest.fn();
      await service.submitPrompt(1, 'Review', undefined, undefined, {
        waitForCompletion: false, onAccepted: receipt,
      });
      expect(receipt).toHaveBeenCalledWith('running');
      expect(child.stdin.writes.map(line => JSON.parse(line)).filter(command =>
        ['set_model', 'set_thinking_level', 'prompt'].includes(command.type),
      )).toMatchObject([
        { type: 'set_model', provider: 'anthropic', modelId: 'claude-sonnet' },
        { type: 'set_thinking_level', level: 'high' },
        { type: 'prompt', message: 'Review' },
      ]);
    } finally { await service.onModuleDestroy(); }
  });

  it('passes the socket-mode MCP endpoint to the Pi extension environment', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      ELEVENEX_DESKTOP_SOCKET: '/private/backend.sock',
      ELEVENEX_MCP_URL: 'http://127.0.0.1:43210/api/mcp',
    });
    const { service } = createService();
    mockSpawn.mockReturnValue(
      createPiProcess('/tmp/pi-socket-mcp.jsonl') as never,
    );
    try {
      await service.submitPrompt(1, 'Hello');
      expect(mockBuildAugmentedEnv).toHaveBeenCalledWith(
        expect.objectContaining({
          ELEVENEX_MCP_URL: 'http://127.0.0.1:43210/api/mcp',
          ELEVENEX_AGENT_TOKEN: 'evx_pi_test',
        }),
        '/repo/session-1',
      );
    } finally {
      await service.onModuleDestroy();
      environment.restore();
    }
  });

  it('frees the session for the next message while change evidence is still rendering', async () => {
    let release!: () => void;
    const changes = { begin: jest.fn(async () => undefined), finish: jest.fn(async () => undefined), cancelSession: jest.fn() };
    const rendering = new Promise<void>(started => {
      changes.finish.mockImplementationOnce(() => {
        started();
        return new Promise(resolve => { release = () => resolve(undefined); });
      });
    });
    const { service } = createService({ turnChanges: changes });
    mockSpawn.mockReturnValue(createPiProcess('/tmp/pi-slow-evidence.jsonl') as never);
    try {
      const first = service.submitPrompt(1, 'First turn');
      await rendering;
      const accepted = jest.fn();
      await service.submitPrompt(1, 'Second turn', undefined, undefined, {
        waitForCompletion: false, human: true, beforeDispatch: jest.fn(), onAccepted: accepted,
      });
      expect(accepted).toHaveBeenCalledWith('running');
      release();
      await first;
    } finally { release(); await service.onModuleDestroy(); }
  });

  it('completes the reply and allows the next prompt when final evidence fails', async () => {
    const changes = { begin: jest.fn(async () => undefined), finish: jest.fn(async () => undefined), cancelSession: jest.fn() };
    changes.finish.mockRejectedValueOnce(new Error('Cannot save final evidence'));
    const { service, sessions } = createService({ turnChanges: changes });
    const child = createPiProcess('/tmp/pi-final-evidence-failure.jsonl');
    mockSpawn.mockReturnValue(child as never);
    try {
      await service.submitPrompt(1, 'First turn');
      expect(sessions.markCompletionUnreviewed).toHaveBeenCalledTimes(1);
      await service.submitPrompt(1, 'Second explicit turn');
      expect(child.stdin.writes.filter(line => JSON.parse(line).type === 'prompt')).toHaveLength(2);
      expect(sessions.markCompletionUnreviewed).toHaveBeenCalledTimes(2);
    } finally { await service.onModuleDestroy(); }
  });
  it('persists one unseen completion when a real prompt finishes', async () => {
    const { service, sessions } = createService();
    mockSpawn.mockReturnValue(createPiProcess('/tmp/pi-completion.jsonl') as never);
    try {
      await service.submitPrompt(1, 'Finish a reply');
      expect(sessions.markCompletionUnreviewed).toHaveBeenCalledWith(1, 'completed');
      await service.getRuntimeState(1);
      expect(sessions.markCompletionUnreviewed).toHaveBeenCalledTimes(1);
    } finally { await service.onModuleDestroy(); }
  });
  it('does not turn marker-write failures into failed or repeated agent work', async () => {
    const { service, sessions } = createService();
    sessions.markCompletionUnreviewed.mockRejectedValueOnce(new Error('Temporary database failure'));
    const child = createPiProcess('/tmp/pi-completion-failure.jsonl');
    mockSpawn.mockReturnValue(child as never);
    try {
      await service.submitPrompt(1, 'Finish a reply');
      expect(sessions.markCompletionUnreviewed).toHaveBeenCalledTimes(1);
      expect((await service.getRuntimeState(1)).runPhase).toBe('idle');
      expect(child.stdin.writes.filter(line => JSON.parse(line).type === 'prompt')).toHaveLength(1);
    } finally { await service.onModuleDestroy(); }
  });
  it('does not restart a disposed runtime for an effort capability read', async () => {
    const { service } = createService();
    mockSpawn.mockReturnValue(createPiProcess('/tmp/pi-thinking-cleanup.jsonl') as never);
    await service.submitPrompt(1, 'Hello');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
    const models = createDeferred<{ models: unknown[] }>();
    const send = jest.spyOn(PiSessionRuntime.prototype, 'send')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ model: { provider: 'local', id: 'model' }, thinkingLevel: 'high' })
      .mockImplementationOnce(() => models.promise);
    try {
      const updating = service.setReasoningEffort(1, 'high');
      for (let i = 0; i < 20 && send.mock.calls.length < 3; i++) await Promise.resolve();
      expect(send).toHaveBeenCalledTimes(3);
      await service.cleanupSession(1);
      models.resolve({ models: [] });
      await updating;
      expect(send.mock.calls.map(([command]) => command.type)).toEqual(['set_thinking_level', 'get_state', 'get_available_models']);
    } finally {
      models.resolve({ models: [] });
      send.mockRestore();
      clock.mockRestore();
      await service.onModuleDestroy();
    }
  });
  it('reuses the running CLI model catalog across turns', async () => {
    const { service } = createService();
    const child = createPiProcess('/tmp/pi-model-cache.jsonl');
    mockSpawn.mockReturnValue(child as never);
    try {
      await service.submitPrompt(1, 'First prompt');
      await service.submitPrompt(1, 'Second prompt');
      const commands = child.stdin.writes.map(line => JSON.parse(line).type);
      expect(commands.filter(type => type === 'get_available_models')).toHaveLength(1);
      expect(commands.filter(type => type === 'get_available_thinking_levels')).toHaveLength(1);
      expect(commands.filter(type => type === 'prompt')).toHaveLength(2);
    } finally { await service.onModuleDestroy(); }
  });
  it('sends element prose and actual image data together through native Pi RPC', async () => {
    const { service } = createService();
    const child = createPiProcess('/tmp/pi-element.jsonl'); mockSpawn.mockReturnValue(child as never);
    try {
      const prompt = 'Align ❶ (image 1).';
      await service.submitPrompt(1, prompt, undefined, [{ mediaType: 'image/jpeg', data: '/9j/image' }]);
      const commands = child.stdin.writes.map(line => JSON.parse(line) as Record<string, unknown>);
      expect(commands.find(command => command.type === 'prompt')).toMatchObject({ message: prompt, images: [{ type: 'image', mimeType: 'image/jpeg', data: '/9j/image' }] });
    } finally { await service.onModuleDestroy(); }
  });

  it('retains a cold effort without spawning, applies it through native RPC, and rejects failed changes', async () => {
    const { service } = createService();
    const child = createPiProcess('/tmp/pi-thinking.jsonl');
    mockSpawn.mockReturnValue(child as never);
    await service.setReasoningEffort(1, 'minimal');
    expect(mockSpawn).not.toHaveBeenCalled();
    await service.submitPrompt(1, 'Hello');
    const commands = child.stdin.writes.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    const set = commands.findIndex(
      (command) => command.type === 'set_thinking_level',
    );
    const prompt = commands.findIndex((command) => command.type === 'prompt');
    expect(commands[set]).toMatchObject({ level: 'minimal' });
    expect(set).toBeLessThan(prompt);
    expect(commands[prompt]).not.toHaveProperty('reasoningEffort');
    await service.setReasoningEffort(1, 'high');
    expect(
      child.stdin.writes.some(
        (line) =>
          JSON.parse(line).type === 'set_thinking_level' &&
          JSON.parse(line).level === 'high',
      ),
    ).toBe(true);
    const send = jest
      .spyOn(PiSessionRuntime.prototype, 'send')
      .mockRejectedValueOnce(new Error('unsupported'));
    await expect(service.setReasoningEffort(1, 'max')).rejects.toThrow(
      'unsupported',
    );
    send.mockRestore();
    expect((await service.getRuntimeState(1)).reasoningEffort).toBe('high');
    await service.onModuleDestroy();
  });
  const originalIdleMs = process.env.PI_RUNTIME_IDLE_MS;
  const originalIdleCap = process.env.PI_RUNTIME_IDLE_CAP;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockBuildAugmentedEnv.mockResolvedValue({ PATH: '/mock/bin' });
    delete process.env.PI_RUNTIME_IDLE_MS;
    delete process.env.PI_RUNTIME_IDLE_CAP;
  });

  it('waits for the first catalog instead of returning an empty list while discovery runs', async () => {
    const { service } = createService();
    const response = createDeferred<{ models: { provider: string; id: string; name: string }[] }>();
    const start = jest.spyOn(PiSessionRuntime.prototype, 'start').mockResolvedValue(undefined);
    const send = jest.spyOn(PiSessionRuntime.prototype, 'send').mockReturnValue(response.promise);
    const stop = jest.spyOn(PiSessionRuntime.prototype, 'stop').mockResolvedValue(undefined);
    try {
      let settled = false;
      const first = service.getModelCatalog().then(catalog => { settled = true; return catalog; });
      const second = service.getModelCatalog();
      await Promise.resolve();
      expect(settled).toBe(false);
      response.resolve({ models: [{ provider: 'local', id: 'available', name: 'Available' }] });
      const catalogs = await Promise.all([first, second]);
      expect(catalogs.map(catalog => catalog.models[0].id)).toEqual(['local/available', 'local/available']);
      expect(start).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      start.mockRestore(); send.mockRestore(); stop.mockRestore();
      await service.onModuleDestroy();
    }
  });

  it('queues one fresh CLI probe after an automatic probe for concurrent reloads', async () => {
    const { service } = createService();
    const runtimeService = service as any;
    const previous = createDeferred<void>();
    runtimeService.modelsRefreshPromise = previous.promise.finally(() => {
      runtimeService.modelsRefreshPromise = null;
    });
    const start = jest
      .spyOn(PiSessionRuntime.prototype, 'start')
      .mockResolvedValue(undefined);
    const send = jest
      .spyOn(PiSessionRuntime.prototype, 'send')
      .mockResolvedValue({
        models: [{ provider: 'local', id: 'new', name: 'New' }],
      });
    const stop = jest
      .spyOn(PiSessionRuntime.prototype, 'stop')
      .mockResolvedValue(undefined);
    try {
      const first = service.getModelCatalog(true);
      const second = service.getModelCatalog(true);
      expect(start).not.toHaveBeenCalled();
      previous.resolve();
      const results = await Promise.all([first, second]);
      expect(results.map((catalog) => catalog.models[0].id)).toEqual([
        'local/new',
        'local/new',
      ]);
      expect(start).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
      runtimeService.runtimes.set(7, {
        runtime: {
          send: jest
            .fn()
            .mockResolvedValue({
              models: [{ provider: 'project', id: 'old', reasoning: true }],
            }),
        },
      });
      await runtimeService.refreshModels(7);
      expect((await service.getModelCatalog()).models[0].id).toBe('local/new');
      runtimeService.runtimes.delete(7);
    } finally {
      start.mockRestore();
      send.mockRestore();
      stop.mockRestore();
      await service.onModuleDestroy();
    }
  });

  it('coalesces concurrent session startup into one Pi process', async () => {
    const { service } = createService();
    mockSpawn.mockReturnValue(
      createPiProcess('/tmp/pi-session.jsonl') as never,
    );
    const runtimeService = service as unknown as {
      ensureRuntime(id: number): Promise<unknown>;
    };
    const [first, second] = await Promise.all([
      runtimeService.ensureRuntime(1),
      runtimeService.ensureRuntime(1),
    ]);
    expect(first).toBe(second);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    await service.onModuleDestroy();
  });

  it.each([
    'prompt lookup',
    'runtime lookup',
    'token',
    'config directory',
    'extension path',
    'environment',
    'status update',
    'change capture',
  ])(
    'drains cleanup during %s without a late prompt or publication',
    async (stage) => {
      jest.useRealTimers();
      const { service, sessions, tokens } = createService();
      const session = await sessions.findOne(1);
      const pending = createDeferred<any>();
      const entered = createDeferred<void>();
      const pause = () => {
        entered.resolve();
        return pending.promise;
      };
      let restore: (() => void) | undefined;
      let configDir: string | undefined;
      let value: unknown;
      const child = createPiProcess('/tmp/pi-session.jsonl');
      mockSpawn.mockReturnValue(child as never);
      switch (stage) {
        case 'prompt lookup':
        case 'runtime lookup':
          sessions.findOne.mockImplementationOnce(pause);
          value = session;
          break;
        case 'token':
          tokens.ensureToken.mockImplementationOnce(pause);
          value = 'token';
          break;
        case 'config directory': {
          sessions.findOne.mockResolvedValue({
            ...session,
            surface: 'agent',
          } as any);
          configDir = await mkdtemp(join(tmpdir(), 'pi-cleanup-race-'));
          const spy = jest.spyOn(fs, 'mkdtemp').mockImplementationOnce(pause);
          restore = () => spy.mockRestore();
          value = configDir;
          break;
        }
        case 'extension path': {
          const spy = jest
            .spyOn(service as any, 'agentExtensionPath')
            .mockImplementationOnce(pause);
          restore = () => spy.mockRestore();
          value = '/mock/extension.js';
          break;
        }
        case 'environment':
          mockBuildAugmentedEnv.mockImplementationOnce(pause);
          value = { PATH: '/mock/bin' };
          break;
        case 'status update':
          sessions.updateStatus.mockImplementationOnce(pause);
          break;
        case 'change capture':
          (service as any).turnChanges = {
            begin: jest.fn(pause),
            finish: jest.fn(),
            cancelSession: jest.fn(),
          };
          break;
      }
      const start = (
        stage === 'runtime lookup'
          ? (service as any).ensureRuntime(1)
          : service.submitPrompt(1, 'Never dispatch this')
      ).catch(() => undefined);
      try {
        await entered.promise;
        const events = jest.fn();
        service.on('event', events);
        let cleaned = false;
        const cleanup = service.cleanupSession(1).then(() => {
          cleaned = true;
        });
        await Promise.resolve();
        expect(cleaned).toBe(false);
        await expect(service.submitPrompt(1, 'During cleanup')).rejects.toThrow(
          'closed',
        );
        pending.resolve(value);
        await Promise.all([start, cleanup]);
        expect(
          child.stdin.writes
            .map((line) => JSON.parse(line))
            .filter((command) => command.type === 'prompt'),
        ).toEqual([]);
        if (stage !== 'status update' && stage !== 'change capture')
          expect(mockSpawn).not.toHaveBeenCalled();
        expect(events).not.toHaveBeenCalled();
        for (const map of [
          'runtimes',
          'runtimeStarts',
          'initializingRuns',
          'runtimeStates',
          'activeRuns',
          'promptTasks',
        ]) {
          expect((service as any)[map].has(1)).toBe(false);
        }
        if (configDir)
          await expect(fs.stat(configDir)).rejects.toMatchObject({
            code: 'ENOENT',
          });
      } finally {
        pending.resolve(value);
        await start;
        restore?.();
        await service.onModuleDestroy();
        if (configDir) await rm(configDir, { recursive: true, force: true });
      }
    },
  );

  it('drains module shutdown while a runtime is still being created', async () => {
    const { service, tokens } = createService();
    const pending = createDeferred<string>();
    const entered = createDeferred<void>();
    tokens.ensureToken.mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    });
    const start = service.submitPrompt(1, 'Old prompt');
    await entered.promise;
    const shutdown = service.onModuleDestroy();
    pending.resolve('token');
    await Promise.all([start, shutdown]);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect((service as any).runtimeStarts.size).toBe(0);
    await expect(service.submitPrompt(1, 'After shutdown')).rejects.toThrow(
      'closed',
    );
  });

  it('ignores an old exit after cleanup and reopen without touching the replacement run', async () => {
    jest.useRealTimers();
    const { service } = createService();
    mockSpawn.mockImplementation(() => createPiProcess('/tmp/pi-session.jsonl') as never);
    const old = await (service as any).ensureRuntime(1);
    await service.cleanupSession(1);
    await (service as any).ensureRuntime(1);
    const replacement = (service as any).runtimes.get(1);
    const run = { resolveCompletion: jest.fn() };
    (service as any).activeRuns.set(1, run);
    const events = jest.fn();
    service.on('event', events);
    old.emit('exit', { message: 'Old process finally exited' });
    expect((service as any).runtimes.get(1)).toBe(replacement);
    expect((service as any).activeRuns.get(1)).toBe(run);
    expect(run.resolveCompletion).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
    (service as any).activeRuns.delete(1);
    await service.onModuleDestroy();
  });

  it('keeps socket ownership across cleanup and only schedules idle shutdown after the last tab detaches', async () => {
    jest.useRealTimers();
    const { service } = createService();
    mockSpawn.mockImplementation(
      () => createPiProcess('/tmp/pi-session.jsonl') as never,
    );
    service.onClientAttached(1);
    service.onClientAttached(1);
    await (service as any).ensureRuntime(1);
    await service.cleanupSession(1);
    await (service as any).ensureRuntime(1);
    const entry = (service as any).runtimes.get(1);
    expect(entry.attachedClients).toBe(2);
    service.onClientDetached(1);
    expect(entry.attachedClients).toBe(1);
    expect(entry.idleTimer).toBeNull();
    service.onClientDetached(1);
    expect(entry.attachedClients).toBe(0);
    expect(entry.idleTimer).not.toBeNull();
    expect((service as any).clientCounts.has(1)).toBe(false);
    await service.onModuleDestroy();
  });

  it('publishes first-run native context records before a run is registered and clears unknown post-compaction usage', async () => {
    const { service } = createService();
    const child = createPiProcess('/tmp/pi-session.jsonl');
    mockSpawn.mockReturnValue(child as never);
    await (service as any).ensureRuntime(1);
    const states: any[] = [];
    service.on('event', (event: any) => {
      if (event.type === 'run_state') states.push(event.payload);
    });
    const sendContext = (
      tokens: number | null,
      contextWindow = 200_000,
      apiUsage?: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
      },
    ) =>
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            type: 'extension_ui_request',
            id: 'ctx',
            method: 'setStatus',
            statusKey: 'elevenex_context_usage',
            statusText: JSON.stringify({
              model: 'anthropic/sonnet',
              usage: { tokens, contextWindow, percent: 99 },
              apiUsage,
            }),
          }) + '\n',
        ),
      );
    sendContext(50_000);
    expect(states.at(-1).contextUsage).toMatchObject({
      percentage: 25,
      totalTokens: 50_000,
      maxTokens: 200_000,
    });
    expect(states.at(-1).contextUsage.tokenBreakdownAvailable).toBe(false);
    sendContext(100_000, 1_000_000, {
      input: 10_000,
      output: 5_000,
      cacheRead: 80_000,
      cacheWrite: 5_000,
    });
    expect(states.at(-1).contextUsage).toMatchObject({
      percentage: 10,
      inputTokens: 95_000,
      outputTokens: 5_000,
      cacheReadInputTokens: 80_000,
      cacheCreationInputTokens: 5_000,
      tokenBreakdownAvailable: true,
    });
    sendContext(null);
    expect(states.at(-1).contextUsage).toBeNull();
    await service.cleanupSession(1);
    const count = states.length;
    sendContext(150_000);
    expect(states).toHaveLength(count);
    await service.onModuleDestroy();
  });

  it('clones and slices Pi JSONL history for assistant anchors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-fork-'));
    try {
      const sessionPath = join(root, 'session.jsonl');
      await writeFile(
        sessionPath,
        [
          JSON.stringify({
            id: 'user-entry',
            type: 'message',
            message: {
              role: 'user',
              timestamp: Date.parse('2026-05-22T10:00:00.000Z'),
              content: [{ type: 'text', text: 'hello' }],
            },
          }),
          JSON.stringify({
            id: 'assistant-entry',
            type: 'message',
            message: {
              role: 'assistant',
              timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
              content: [{ type: 'text', text: 'hi' }],
            },
          }),
          JSON.stringify({
            id: 'later-entry',
            type: 'message',
            message: {
              role: 'user',
              timestamp: Date.parse('2026-05-22T10:02:00.000Z'),
              content: [{ type: 'text', text: 'later' }],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const { service } = createService({ piSessionPath: sessionPath });

      const result = await service.forkConversation({
        parentSessionId: 1,
        childSessionId: 2,
        anchorMessageId: 'assistant-entry',
        anchorMessageKind: 'assistant',
        childSessionName: 'Fork',
      });

      expect(result.providerSessionId).toEqual(expect.any(String));
      expect(result.anchorExcerpt).toBe('hi');
      const raw = await readFile(result.providerSessionId!, 'utf8');
      expect(raw).toContain('assistant-entry');
      expect(raw).not.toContain('later-entry');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns Pi user fork draft without copying the selected user message', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-fork-'));
    try {
      const sessionPath = join(root, 'session.jsonl');
      await writeFile(
        sessionPath,
        [
          JSON.stringify({
            id: 'assistant-entry',
            type: 'message',
            message: {
              role: 'assistant',
              timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
              content: [{ type: 'text', text: 'ready' }],
            },
          }),
          JSON.stringify({
            id: 'user-entry',
            type: 'message',
            message: {
              role: 'user',
              timestamp: Date.parse('2026-05-22T10:02:00.000Z'),
              content: [{ type: 'text', text: 'retry this' }],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const { service } = createService({ piSessionPath: sessionPath });

      const result = await service.forkConversation({
        parentSessionId: 1,
        childSessionId: 2,
        anchorMessageId: 'user-entry',
        anchorMessageKind: 'user',
        childSessionName: 'Fork',
      });

      expect(result.draft).toBe('retry this');
      const raw = await readFile(result.providerSessionId!, 'utf8');
      expect(raw).toContain('assistant-entry');
      expect(raw).not.toContain('retry this');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('forks a Pi conversation while a run is active', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-fork-active-'));
    try {
      const sessionPath = join(root, 'session.jsonl');
      await writeFile(
        sessionPath,
        JSON.stringify({
          id: 'assistant-entry',
          type: 'message',
          message: {
            role: 'assistant',
            timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
            content: [{ type: 'text', text: 'hi' }],
          },
        }) + '\n',
        'utf8',
      );
      const { service } = createService({ piSessionPath: sessionPath });
      (service as any).activeRuns.set(1, {});

      const result = await service.forkConversation({
        parentSessionId: 1,
        childSessionId: 2,
        anchorMessageId: 'assistant-entry',
        anchorMessageKind: 'assistant',
        childSessionName: 'Fork',
      });

      expect(result.providerSessionId).toEqual(expect.any(String));
      expect(result.anchorExcerpt).toBe('hi');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rewinds before a selected Pi user message into a new session file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-rewind-'));
    try {
      const sessionPath = join(root, 'session.jsonl');
      await writeFile(
        sessionPath,
        [
          JSON.stringify({ type: 'session', version: 3, id: 'source' }),
          JSON.stringify({
            id: 'first-user',
            parentId: null,
            type: 'message',
            message: {
              role: 'user',
              timestamp: Date.parse('2026-05-22T10:00:00.000Z'),
              content: [{ type: 'text', text: 'first' }],
            },
          }),
          JSON.stringify({
            id: 'abandoned',
            parentId: 'first-user',
            type: 'message',
            message: {
              role: 'user',
              timestamp: Date.parse('2026-05-22T10:00:30.000Z'),
              content: [{ type: 'text', text: 'abandoned branch' }],
            },
          }),
          JSON.stringify({
            id: 'first-assistant',
            parentId: 'first-user',
            type: 'message',
            message: {
              role: 'assistant',
              timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
              content: [{ type: 'text', text: 'done' }],
            },
          }),
          JSON.stringify({
            id: 'edit-user',
            parentId: 'first-assistant',
            type: 'message',
            message: {
              role: 'user',
              timestamp: Date.parse('2026-05-22T10:02:00.000Z'),
              content: [{ type: 'text', text: 'edit this' }],
            },
          }),
          JSON.stringify({
            id: 'old-assistant',
            parentId: 'edit-user',
            type: 'message',
            message: {
              role: 'assistant',
              timestamp: Date.parse('2026-05-22T10:03:00.000Z'),
              content: [{ type: 'text', text: 'old answer' }],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const child = createPiProcess(sessionPath);
      mockSpawn.mockReturnValue(child as never);
      const { service, sessions } = createService({
        piSessionPath: sessionPath,
      });

      const beforeRewind = await service.getHistory(1);
      expect(beforeRewind.map(item => item.content)).toEqual(['first', 'done', 'edit this', 'old answer']);
      const editMessageId = beforeRewind.find(
        (item) => item.content === 'edit this',
      )?.sourceMessageId;
      expect(editMessageId).toBe('edit-user');
      await service.getRuntimeState(1);
      await (service as any).ensureRuntime(1);
      const history = await service.rewindConversation(1, editMessageId!);

      expect(history.map((item) => item.content)).toEqual(['first', 'done']);
      expect(sessions.replaceEditedConversation).toHaveBeenCalledWith(
        1, 'pi', sessionPath, expect.stringContaining('-fork-'), Date.parse('2026-05-22T10:02:00.000Z'),
      );
      const rewoundPath = sessions.replaceEditedConversation.mock.calls[0]?.[3];
      const raw = await readFile(rewoundPath!, 'utf8');
      expect(JSON.parse(raw.split('\n')[0])).toMatchObject({ type: 'session', id: expect.not.stringMatching(/^source$/), parentSession: sessionPath });
      expect(raw).toContain('first-assistant');
      expect(raw).not.toContain('abandoned');
      expect(raw).not.toContain('edit this');
      expect(raw).not.toContain('old answer');
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect((await service.getRuntimeState(1)).liveItems).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('clears the Pi session path when rewinding its first user message', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-rewind-first-'));
    try {
      const sessionPath = join(root, 'session.jsonl');
      await writeFile(
        sessionPath,
        JSON.stringify({
          id: 'first-user',
          type: 'message',
          message: {
            role: 'user',
            timestamp: Date.parse('2026-05-22T10:00:00.000Z'),
            content: [{ type: 'text', text: 'start over' }],
          },
        }) + '\n',
        'utf8',
      );
      const { service, sessions } = createService({
        piSessionPath: sessionPath,
      });

      await expect(
        service.rewindConversation(1, 'first-user'),
      ).resolves.toEqual([]);
      expect(sessions.replaceEditedConversation).toHaveBeenCalledWith(1, 'pi', sessionPath, '-1', Date.parse('2026-05-22T10:00:00.000Z'));
      expect((await service.getRuntimeState(1)).claudeSessionId).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects Pi rewinds while a run is active', async () => {
    const { service, sessions } = createService({
      piSessionPath: '/tmp/pi-session.jsonl',
    });
    (service as any).activeRuns.set(1, {});

    await expect(service.rewindConversation(1, 'user-entry')).rejects.toThrow(
      'Cannot edit a message while Pi is actively running.',
    );
    expect(sessions.replaceEditedConversation).not.toHaveBeenCalled();
  });

  afterEach(() => {
    if (originalIdleMs === undefined) delete process.env.PI_RUNTIME_IDLE_MS;
    else process.env.PI_RUNTIME_IDLE_MS = originalIdleMs;
    if (originalIdleCap === undefined) delete process.env.PI_RUNTIME_IDLE_CAP;
    else process.env.PI_RUNTIME_IDLE_CAP = originalIdleCap;
    jest.useRealTimers();
  });

  it('terminates an idle detached Pi runtime after the configured timeout', async () => {
    const child = createPiProcess('/tmp/pi-session-1.jsonl');
    mockSpawn.mockReturnValue(child as never);
    const { service } = createService({ idleMs: '50' });

    await service.submitPrompt(1, 'hello');

    expect(child.kill).not.toHaveBeenCalled();

    jest.advanceTimersByTime(51);
    await Promise.resolve();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('honors a stop requested during cold initialization and pauses queued prompts', async () => {
    const child = createPiProcess('/tmp/pi-session-1.jsonl');
    mockSpawn.mockReturnValue(child as never);
    const env = createDeferred<NodeJS.ProcessEnv>();
    const envStarted = createDeferred<void>();
    mockBuildAugmentedEnv.mockImplementationOnce(() => {
      envStarted.resolve();
      return env.promise;
    });
    const { service, sessions } = createService({ idleMs: '60000' });
    const first = service.submitPrompt(1, 'first');
    await envStarted.promise;
    await service.interrupt(1);
    await service.submitPrompt(1, 'second');
    env.resolve({ PATH: '/mock/bin' });
    await first;
    expect(sessions.markCompletionUnreviewed).not.toHaveBeenCalled();
    expect(child.stdin.writes.map((write) => JSON.parse(write)).filter((command) => command.type === 'prompt')).toEqual([]);
    expect(await service.getRuntimeState(1)).toMatchObject({
      runPhase: 'idle',
      queuePaused: true,
      pendingPrompts: [expect.objectContaining({ prompt: 'second' })],
    });
    await service.onModuleDestroy();
  });

  it.each(['preferSteering', 'requireSteering'] as const)('steers accepted Pi turns without draining the local queue (%s)', async mode => {
    const child = createPiProcess('/tmp/pi-session-1.jsonl', { holdPrompts: true });
    mockSpawn.mockReturnValue(child as never);
    const { service } = createService({ idleMs: '60000' });
    try {
      await service.submitPrompt(1, 'Original', undefined, undefined, { waitForCompletion: false });
      await service.submitPrompt(1, 'Later', undefined, undefined, { queue: true });
      const accepted = jest.fn();
      await service.submitPrompt(1, 'Redirect', undefined, undefined, {
        [mode]: true, onAccepted: accepted,
      });
      expect(accepted).toHaveBeenCalledWith('steered');
      expect(await service.getRuntimeState(1)).toMatchObject({
        runPhase: 'running', pendingPrompts: [expect.objectContaining({ prompt: 'Later' })],
      });
      const [pending] = (await service.getRuntimeState(1)).pendingPrompts;
      await service.steerPendingPrompt(1, pending.id);
      const commands = child.stdin.writes.map(write => JSON.parse(write));
      expect(commands.filter(command => command.type === 'prompt')).toEqual([
        expect.objectContaining({ message: 'Original' }),
        expect.objectContaining({ message: 'Redirect', streamingBehavior: 'steer' }),
        expect.objectContaining({ message: 'Later', streamingBehavior: 'steer' }),
      ]);
      expect(commands.some(command => command.type === 'abort')).toBe(false);
      expect((await service.getRuntimeState(1)).pendingPrompts).toEqual([]);
      child.stdout.emit('data', Buffer.from('{"type":"agent_end"}\n'));
    } finally {
      await service.onModuleDestroy();
    }
  });

  it('retires an agent steering dispatch when the native turn finishes without a user echo', async () => {
    jest.useRealTimers();
    const child = createPiProcess('/tmp/pi-steering.jsonl', { holdPrompts: true });
    mockSpawn.mockReturnValue(child as never);
    const { service } = createService({ idleMs: '60000' });
    try {
      await service.submitPrompt(1, 'Initial', undefined, undefined, { waitForCompletion: false });
      await service.submitPrompt(1, sessionAgentPrompt('Follow up', { sessionId: 7 }, 'message'),
        undefined, undefined, { queue: true, agentMessage: true });
      const [queued] = (await service.getRuntimeState(1)).pendingPrompts;
      await service.steerPendingPrompt(1, queued.id);
      child.stdout.emit('data', Buffer.from('{"type":"agent_end"}\n'));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await service.getRuntimeState(1)).toMatchObject({
        runPhase: 'idle', pendingPrompts: [], dispatchingPrompts: [],
      });
    } finally { await service.onModuleDestroy(); }
  });

  it('holds Pi completion across a native end and start racing steering admission', async () => {
    const nativeEvent = (type: string) => child.stdout.emit('data', Buffer.from(JSON.stringify({ type }) + '\n'));
    const child = createPiProcess('/tmp/pi-session-1.jsonl', {
      holdPrompts: true,
      onSteer: () => {
        nativeEvent('agent_end');
        nativeEvent('agent_start');
      },
    });
    mockSpawn.mockReturnValue(child as never);
    const { service, sessions } = createService({ idleMs: '60000' });
    try {
      const accepted = createDeferred<void>();
      const original = service.submitPrompt(1, 'Original', undefined, undefined, {
        waitForCompletion: false, onAccepted: () => accepted.resolve(),
      });
      await accepted.promise;
      await original;
      await service.submitPrompt(1, 'Redirect', undefined, undefined, { preferSteering: true });
      expect((await service.getRuntimeState(1)).runPhase).toBe('running');
      expect(sessions.markCompletionUnreviewed).not.toHaveBeenCalled();
      nativeEvent('agent_end');
    } finally {
      await service.onModuleDestroy();
    }
  });

  it('queues prompts submitted while the Pi run is still initializing', async () => {
    const child = createPiProcess('/tmp/pi-session-1.jsonl');
    mockSpawn.mockReturnValue(child as never);
    const env = createDeferred<NodeJS.ProcessEnv>();
    const envStarted = createDeferred<void>();
    mockBuildAugmentedEnv.mockImplementationOnce(() => {
      envStarted.resolve();
      return env.promise;
    });
    const { service } = createService({ idleMs: '60000' });

    const firstPrompt = service.submitPrompt(1, 'first');
    await envStarted.promise;

    await service.submitPrompt(1, 'second');
    expect((service as any).ensureRuntimeState(1).pendingPrompts).toEqual([
      expect.objectContaining({ prompt: 'second' }),
    ]);
    expect(mockSpawn).not.toHaveBeenCalled();

    env.resolve({ PATH: '/mock/bin' });
    await firstPrompt;

    const promptMessages = () =>
      child.stdin.writes
        .map((write) => JSON.parse(write) as { type: string; message?: string })
        .filter((write) => write.type === 'prompt')
        .map((write) => write.message);

    expect(promptMessages()).toEqual(['first']);

    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    expect(promptMessages()).toEqual(['first', 'second']);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    await service.onModuleDestroy();
  });

  it('closes the oldest idle detached runtime when the global cap is exceeded', async () => {
    const first = createPiProcess('/tmp/pi-session-1.jsonl');
    const second = createPiProcess('/tmp/pi-session-2.jsonl');
    mockSpawn
      .mockReturnValueOnce(first as never)
      .mockReturnValueOnce(second as never);
    const { service } = createService({ idleMs: '60000', idleCap: '1' });

    await service.submitPrompt(1, 'first');
    await service.submitPrompt(2, 'second');

    expect(first.kill).toHaveBeenCalledWith('SIGTERM');
    expect(second.kill).not.toHaveBeenCalled();
  });

  it('reconciles streamed thinking/text items with the final message_end snapshot instead of duplicating them', async () => {
    const { service } = createService();
    const sessionId = 1;
    const timestamp = Date.parse('2026-05-22T10:01:00.000Z');
    const partialMessage = {
      role: 'assistant',
      timestamp,
      content: [
        { type: 'thinking', thinking: 'partial reasoning' },
        { type: 'text', text: 'partial answer' },
      ],
    };
    const finalMessage = {
      role: 'assistant',
      timestamp,
      content: [
        { type: 'thinking', thinking: 'full reasoning' },
        { type: 'text', text: 'full answer' },
      ],
    };

    (service as any).handlePiEvent(sessionId, {
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
      message: partialMessage,
    });
    (service as any).handlePiEvent(sessionId, {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'partial reasoning',
      },
      message: partialMessage,
    });
    (service as any).handlePiEvent(sessionId, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_start', contentIndex: 1 },
      message: partialMessage,
    });
    (service as any).handlePiEvent(sessionId, {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 1,
        delta: 'partial answer',
      },
      message: partialMessage,
    });
    (service as any).handlePiEvent(sessionId, {
      type: 'message_end',
      message: finalMessage,
    });

    const state = await service.getRuntimeState(sessionId);
    const thinkingItems = state.liveItems.filter(
      (item) => item.kind === 'thinking',
    );
    const assistantItems = state.liveItems.filter(
      (item) => item.kind === 'assistant',
    );

    expect(thinkingItems).toHaveLength(1);
    expect(thinkingItems[0]?.content).toBe('full reasoning');
    expect(assistantItems).toHaveLength(1);
    expect(assistantItems[0]?.content).toBe('full answer');
  });

  it('recovers history from the live RPC process when the session file has not been flushed yet', async () => {
    const missingSessionFile = join(
      tmpdir(),
      `pi-missing-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
    );
    const child = createPiProcess(missingSessionFile, {
      entries: [
        {
          id: 'user-entry',
          type: 'message',
          message: {
            role: 'user',
            timestamp: Date.parse('2026-05-22T10:00:00.000Z'),
            content: [{ type: 'text', text: 'hello' }],
          },
        },
        {
          id: 'assistant-entry',
          type: 'message',
          message: {
            role: 'assistant',
            timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
            content: [
              {
                type: 'thinking',
                thinking: 'persisted reasoning',
                textSignature: 'sig-live',
              },
            ],
          },
        },
      ],
    });
    mockSpawn.mockReturnValue(child as never);
    const { service } = createService({
      piSessionPath: missingSessionFile,
      idleMs: '60000',
    });

    await service.submitPrompt(1, 'hello');

    // Simulate the in-flight assistant message streaming after reattach: the
    // entries above are not on disk yet, and the live stream holds fresher
    // content under the same item id.
    const streamingMessage = {
      role: 'assistant',
      timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
      content: [{ type: 'thinking', thinking: '', textSignature: 'sig-live' }],
    };
    emitPiEvent(service, 1, {
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
      message: streamingMessage,
    });
    emitPiEvent(service, 1, {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'streamed reasoning',
      },
      message: streamingMessage,
    });

    const history = await service.getHistory(1);

    expect(history.map((item) => item.kind)).toEqual(['user', 'thinking']);
    expect(history[0]?.content).toBe('hello');
    // The live copy wins over the persisted snapshot for the same id.
    expect(history[1]?.content).toBe('streamed reasoning');

    // Reading history must not wipe the in-flight streamed items: runtime
    // snapshots sent to reattaching clients still need them.
    const state = await service.getRuntimeState(1);
    expect(state.liveItems.map((item) => item.kind)).toEqual(['thinking']);
    expect(state.liveItems[0]?.content).toBe('streamed reasoning');
  });

  it('overlays streamed live items on flushed file history without duplicating them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-history-overlay-'));
    try {
      const sessionPath = join(root, 'session.jsonl');
      await writeFile(
        sessionPath,
        [
          JSON.stringify({
            id: 'user-entry',
            type: 'message',
            message: {
              role: 'user',
              timestamp: Date.parse('2026-05-22T10:00:00.000Z'),
              content: [{ type: 'text', text: 'hello' }],
            },
          }),
          JSON.stringify({
            id: 'assistant-entry',
            type: 'message',
            message: {
              role: 'assistant',
              timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
              content: [
                {
                  type: 'thinking',
                  thinking: 'persisted reasoning',
                  textSignature: 'sig-file',
                },
              ],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const { service } = createService({ piSessionPath: sessionPath });

      const streamingMessage = {
        role: 'assistant',
        timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
        content: [
          { type: 'thinking', thinking: '', textSignature: 'sig-file' },
        ],
      };
      emitPiEvent(service, 1, {
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
        message: streamingMessage,
      });
      emitPiEvent(service, 1, {
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_delta',
          contentIndex: 0,
          delta: 'fresher streamed reasoning',
        },
        message: streamingMessage,
      });

      const history = await service.getHistory(1);

      expect(history.map((item) => item.kind)).toEqual(['user', 'thinking']);
      expect(history[1]?.content).toBe('fresher streamed reasoning');

      const state = await service.getRuntimeState(1);
      expect(state.liveItems).toHaveLength(1);
      expect(history[1]?.id).toBe(state.liveItems[0]?.id);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns the streamed live items when neither session file nor runtime exists', async () => {
    const { service } = createService();

    const streamingMessage = {
      role: 'assistant',
      timestamp: Date.parse('2026-05-22T10:01:00.000Z'),
      content: [{ type: 'thinking', thinking: '', textSignature: 'sig-cold' }],
    };
    emitPiEvent(service, 1, {
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
      message: streamingMessage,
    });
    emitPiEvent(service, 1, {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'orphaned stream',
      },
      message: streamingMessage,
    });

    const history = await service.getHistory(1);

    expect(history.map((item) => item.kind)).toEqual(['thinking']);
    expect(history[0]?.content).toBe('orphaned stream');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('restores Pi compaction and interruption as activity in the same turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-transcript-notices-'));
    try {
      const path = join(root, 'session.jsonl');
      const timestamp = Date.parse('2026-11-22T09:00:00Z');
      const content = [{ type: 'text', text: 'Report progress' }];
      const records = [
        { id: 'prompt', type: 'message', message: { role: 'user', timestamp, content } },
        { id: 'compact', type: 'compaction', timestamp: new Date(timestamp + 1).toISOString(), tokensBefore: 90000 },
        { id: 'private', type: 'custom_message', display: false, content: 'Internal extension context' },
        { id: 'visible', type: 'custom_message', display: true, content: 'Extension ready' },
        { id: 'reply', type: 'message', message: {
          role: 'assistant', timestamp: timestamp + 2, stopReason: 'aborted', content: [{ type: 'text', text: 'Partial reply' }],
        } },
        { id: 'failed', type: 'message', message: { role: 'assistant', timestamp: timestamp + 3,
          stopReason: 'error', errorMessage: 'Model unavailable', content: [] } },
      ];
      await writeFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
      const { service } = createService({ piSessionPath: path });
      expect(await service.getHistory(1)).toMatchObject([
        { kind: 'user', content: 'Report progress' },
        { kind: 'system', notice: { kind: 'compaction' } },
        { kind: 'system', content: 'Pi extension message\n\nExtension ready' },
        { kind: 'assistant', content: 'Partial reply' },
        { kind: 'system', notice: { kind: 'interruption' } },
        { kind: 'error', isError: true, content: 'Model unavailable' },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps one prompt and one tool across Pi events and a saved transcript without signatures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-transcript-identities-'));
    try {
      const path = join(root, 'session.jsonl');
      const timestamp = Date.parse('2026-11-22T09:00:00Z');
      const prompt = { role: 'user', timestamp, content: [{ type: 'text', text: 'Check the notes.' }] };
      const toolCall = { type: 'toolCall', id: 'tool', name: 'read', arguments: { path: 'notes.txt' } };
      const partial = { role: 'assistant', timestamp: timestamp + 1, content: [] };
      const first = { ...partial, content: [{ type: 'text', text: 'Checking.' }, toolCall] };
      const receipt = { role: 'toolResult', toolCallId: 'tool', toolName: 'read',
        timestamp: timestamp + 2, content: [{ type: 'text', text: 'Notes' }] };
      const answer = { ...partial, content: [{ type: 'text', text: 'Ready.', textSignature: 'on-completion-only' }] };
      await writeFile(path, [prompt, first, receipt, answer].map((message, index) =>
        JSON.stringify({ id: String(index), type: 'message', message })).join('\n') + '\n');
      const { service } = createService({ piSessionPath: path });
      const end = (message: Record<string, unknown>) => emitPiEvent(service, 1, { type: 'message_end', message });
      const stream = () => emitPiEvent(service, 1, { type: 'message_update',
        assistantMessageEvent: { type: 'text_start', contentIndex: 0 }, message: partial });
      end(prompt);
      stream();
      emitPiEvent(service, 1, { type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1, toolCall }, message: partial });
      end(first);
      emitPiEvent(service, 1, { type: 'tool_execution_start', toolCallId: 'tool', toolName: 'read', args: toolCall.arguments });
      emitPiEvent(service, 1, { type: 'tool_execution_end', toolCallId: 'tool', toolName: 'read', result: { content: receipt.content } });
      end(receipt);
      stream();
      end(answer);
      const live = (await service.getRuntimeState(1)).liveItems;
      expect(live.map(row => row.kind)).toEqual(['user', 'assistant', 'tool_use', 'tool_result', 'assistant']);
      expect(new Set(live.map(row => row.id)).size).toBe(live.length);
      const history = await service.getHistory(1);
      expect(history.map(row => row.id)).toEqual(live.map(row => row.id));
      expect(history.filter(row => row.kind === 'assistant').map(row => row.content)).toEqual(['Checking.', 'Ready.']);
      expect(history[0].transcriptMessageId).toBe('0');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keys RPC streams without update messages at message_start and keeps equal replies distinct', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-rpc-stream-identities-'));
    try {
      const path = join(root, 'session.jsonl');
      const timestamp = Date.parse('2026-12-01T23:50:42Z');
      const reply = (offset: number) => ({ role: 'assistant', timestamp: timestamp + offset, stopReason: 'stop',
        content: [{ type: 'text', text: 'PI-READY' }] });
      // Pi saves a system message beside the conversation; entry ids are not message ids.
      const saved = [{ role: 'system', timestamp: timestamp - 2, content: 'System' },
        { role: 'user', timestamp: timestamp - 1, content: [{ type: 'text', text: 'Reply twice.' }] }, reply(0), reply(5)];
      await writeFile(path, saved.map((message, index) =>
        JSON.stringify({ id: 'e' + index, type: 'message', message })).join('\n') + '\n');
      const { service } = createService({ piSessionPath: path });
      emitPiEvent(service, 1, { type: 'message_end', message: saved[1] });
      for (const offset of [0, 5]) {
        // Pi 1.x RPC strips `message` from message_update; only message_start carries the timestamp.
        emitPiEvent(service, 1, { type: 'message_start', message: { ...reply(offset), content: [] } });
        emitPiEvent(service, 1, { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
        emitPiEvent(service, 1, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'PI-READY' } });
        emitPiEvent(service, 1, { type: 'message_end', message: reply(offset) });
      }
      const live = (await service.getRuntimeState(1)).liveItems;
      expect(live.map(row => row.id)).toEqual([`pi:user:${timestamp - 1}:user`,
        `pi:assistant:${timestamp}:text_start:0`, `pi:assistant:${timestamp + 5}:text_start:0`]);
      const history = await service.getHistory(1);
      expect(history.map(row => row.id)).toEqual(live.map(row => row.id));
      expect(history.filter(row => row.kind === 'assistant').map(row => row.content)).toEqual(['PI-READY', 'PI-READY']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not spawn a runtime or persist a Pi session path when fetching autocomplete for a session with no active run', async () => {
    const { service, sessions } = createService();

    const items = await service.getAutocompleteItems(1);

    expect(items).toEqual([]);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(sessions.updatePiSessionPath).not.toHaveBeenCalled();
  });

  it('queries the already-running Pi process for autocomplete instead of spawning a new one', async () => {
    const child = createPiProcess('/tmp/pi-session-1.jsonl');
    mockSpawn.mockReturnValue(child as never);
    const { service } = createService();

    await service.submitPrompt(1, 'first');
    await service.getAutocompleteItems(1);

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const sentTypes = child.stdin.writes.map(
      (write) => (JSON.parse(write) as { type: string }).type,
    );
    expect(sentTypes).toContain('get_commands');
  });

  it('discovers cold Pi skills natively without creating or changing a saved session', async () => {
    const child = createPiProcess('/tmp/probe.jsonl', {
      commands: [{ name: 'skill:review', source: 'skill', description: 'Review changes' }],
    });
    mockSpawn.mockReturnValue(child as never);
    const { service, sessions } = createService();
    expect(await service.getComposerCommands(1, new AbortController().signal)).toEqual([
      expect.objectContaining({ kind: 'skill', insertText: '/skill:review' }),
    ]);
    expect(mockSpawn).toHaveBeenCalledWith(expect.anything(), ['--mode', 'rpc', '--no-session', '--no-extensions'],
      expect.objectContaining({ cwd: '/repo/session-1' }));
    expect(sessions.updatePiSessionPath).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalled();
  });
});
