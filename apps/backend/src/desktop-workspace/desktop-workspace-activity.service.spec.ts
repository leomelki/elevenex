import { Test, type TestingModule } from '@nestjs/testing';
import { EventEmitter } from 'node:events';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import {
  ClaudeHooksService,
  type ClaudeSessionActivity,
} from '../claude-hooks/claude-hooks.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
jest.mock('../sessions/sessions.service.js', () => ({ SessionsService: class SessionsService {} }));
import {
  DesktopWorkspaceActivityService,
  type WorkspaceSessionActivity,
} from './desktop-workspace-activity.service.js';

const session = (
  id: number,
  patch: Partial<WorkspaceSessionActivity> = {},
): WorkspaceSessionActivity => ({
  id,
  activeAgentProvider: 'claude',
  status: 'created',
  hasUnreviewedCompletion: false,
  lastCompletionAt: null,
  ...patch,
});
describe('bounded workspace sidebar activity', () => {
  let module: TestingModule;
  let service: DesktopWorkspaceActivityService;
  let navigation: NavigationEventsService;
  const snapshots = new Map<number, ClaudeSessionActivity>();
  const sessions = new EventEmitter();
  const codex = Object.assign(new EventEmitter(), { info: { id: 'codex' } });
  const providers = new Map(['claude', 'codex', 'pi', 'opencode', 'custom-harness'].map(id => [id, id === 'codex' ? codex : Object.assign(new EventEmitter(), { info: { id } })]));
  const provider = Object.assign(new EventEmitter(), {
    info: { id: 'claude' },
    getRuntimeState: jest.fn(),
    getHistory: jest.fn(),
    getSnapshot: jest.fn(),
  });
  const hooks = Object.assign(new EventEmitter(), {
    getActivity: (id: number): ClaudeSessionActivity =>
      snapshots.get(id) ?? {
        activityStatus: 'idle',
        actionKind: null,
        actionLabel: null,
        backgroundActive: false,
      },
  });
  const emit = (id: number, state: object) =>
    provider.emit('event', {
      type: 'run_state',
      payload: { sessionId: id, ...state },
    });
  beforeEach(async () => {
    snapshots.clear();
    providers.set('claude', provider);
    for (const runtime of providers.values()) runtime.removeAllListeners();
    provider.removeAllListeners();
    hooks.removeAllListeners();
    sessions.removeAllListeners(); codex.removeAllListeners();
    provider.getRuntimeState.mockClear();
    provider.getHistory.mockClear();
    provider.getSnapshot.mockClear();
    module = await Test.createTestingModule({
      providers: [
        DesktopWorkspaceActivityService,
        NavigationEventsService,
        {
          provide: AgentRuntimeRegistryService,
          useValue: {
            listProviders: () => [...providers.values()].map(runtime => runtime.info),
            getProvider: (id: string) => providers.get(id)!,
          },
        },
        { provide: ClaudeHooksService, useValue: hooks },
        { provide: SessionsService, useValue: sessions },
      ],
    }).compile();
    await module.init();
    service = module.get(DesktopWorkspaceActivityService);
    navigation = module.get(NavigationEventsService);
  });
  afterEach(async () => module.close());
  it('distinguishes asynchronous input from approvals and invalidates changes within attention', () => {
    const target = session(1);
    const question = { runPhase: 'running', pendingUserInputRequest: {
      requestId: 'q1', isBlocking: false, questions: [{ question: 'Choose a name?' }],
    } };
    emit(1, question);
    const at = navigation.revision;
    expect(service.workActivity(target)).toMatchObject({
      working: true, request: { kind: 'question', blocking: false, key: 'session:1:q1', question: 'Choose a name?' },
    });
    emit(1, { ...question, tokens: 10 });
    expect(navigation.revision).toBe(at);
    const since = service.workActivity(target).since;
    emit(1, { ...question, runPhase: 'idle' });
    expect(service.workActivity(target)).toMatchObject({ working: false, since });
    expect(navigation.revision).toBeGreaterThan(at);
    emit(1, { runPhase: 'waiting', pendingPermissionRequest: {
      requestId: 'q2', toolName: 'AskUserQuestion', input: { questions: [{ question: 'Use UTC?' }] },
    } });
    expect(navigation.revision).toBeGreaterThan(at);
    expect(service.workActivity(target)).toMatchObject({
      working: false, request: { kind: 'question', blocking: true, question: 'Use UTC?' },
    });
    emit(1, { runPhase: 'waiting', pendingPermissionRequest: {
      requestId: 'q3', toolName: 'Bash', description: 'private command', input: { command: 'secret' },
    } });
    expect(service.workActivity(target).request).toEqual({
      kind: 'permission', key: 'session:1:q3', blocking: true, question: null,
    });
    emit(1, { runPhase: 'idle', pendingPrompts: [{}], queuePaused: true });
    expect(service.workActivity(target)).toMatchObject({ working: false, queuePaused: true });
    expect(service.workActivity(target).request).toBeUndefined();
    expect(provider.getHistory).not.toHaveBeenCalled();
    expect(provider.getRuntimeState).not.toHaveBeenCalled();
  });
  it.each(['claude', 'codex', 'pi', 'opencode', 'custom-harness'])(
    'normalizes every scalar status for %s without hydrating a runtime', providerId => {
      const target = session(1, { activeAgentProvider: providerId, status: 'active' });
      const emitter = providers.get(providerId)!;
      for (const [state, expected] of [
        [{ sessionState: 'requires_action' }, 'attention'],
        [{ sessionState: 'waiting_for_input' }, 'attention'],
        [{ runPhase: 'running', pendingPermissionRequest: {} }, 'attention'],
        [{ runPhase: 'running' }, 'running'],
        [{ runPhase: 'idle', backgroundWork: [{ id: 'agent' }] }, 'running'],
        [{ runPhase: 'idle', backgroundRunActive: true }, 'running'],
        [{ runPhase: 'error', canInterrupt: true }, 'failed'],
        [{ lastError: 'Failed to initialize' }, 'failed'],
        [{ runPhase: 'idle', pendingPrompts: [{}] }, 'queued'],
        [{ runPhase: 'idle', pendingPrompts: [] }, 'done'],
      ] as const) {
        emitter.emit('event', { type: 'run_state', payload: { sessionId: 1, ...state } });
        expect(service.status(target)).toBe(expected);
      }
    },
  );
  it('discovers provider and hook-only candidates and retires them after activity clears', () => {
    emit(1, { runPhase: 'running' });
    emit(2, { runPhase: 'idle', backgroundWork: [{ kind: 'task' }] });
    snapshots.set(3, { activityStatus: 'waiting', actionKind: 'user_input', actionLabel: 'Input needed', backgroundActive: false });
    hooks.emit('status-changed', { sessionId: 3 });
    expect(new Set(service.priorityCandidateIds())).toEqual(new Set([1, 3]));
    emit(1, { runPhase: 'idle' });
    snapshots.delete(3);
    hooks.emit('status-changed', { sessionId: 3 });
    expect(service.priorityCandidateIds()).toEqual([]);
  });
  it('keeps a hook-only running agent discoverable when other sessions send idle hooks', () => {
    snapshots.set(1, { activityStatus: 'running', actionKind: null, actionLabel: null, backgroundActive: false });
    hooks.emit('status-changed', { sessionId: 1 });
    for (let id = 2; id <= 5000; id++) hooks.emit('status-changed', { sessionId: id });
    expect(service.priorityCandidateIds()).toEqual([1]);
    snapshots.delete(1);
    hooks.emit('status-changed', { sessionId: 1 });
    expect(service.priorityCandidateIds()).toEqual([]);
  });
  describe('detached commands', () => {
    const shell = (id: string) => ({ id: `task:${id}`, kind: 'task', label: 'npm run dev' });
    const agent = { id: 'subagent:a', kind: 'subagent', label: 'reviewer' };
    const finished = session(1, { status: 'active', hasUnreviewedCompletion: true, lastCompletionAt: '2026-11-15T00:00:00.000Z' });
    it('separates the agent turn from commands while the legacy status keeps counting them', () => {
      emit(1, { runPhase: 'idle', backgroundWork: [shell('1'), shell('2')] });
      expect(service.view(finished)).toEqual({ status: 'running', turnStatus: 'review', commandCount: 2 });
      emit(1, { runPhase: 'idle', backgroundWork: [shell('1')] });
      expect(service.view(session(1, { status: 'active' }))).toEqual({ status: 'running', turnStatus: 'done', commandCount: 1 });
    });
    it('keeps delegated agents as the agent working and omits the additive fields without commands', () => {
      emit(1, { runPhase: 'idle', backgroundWork: [agent] });
      expect(service.view(finished)).toEqual({ status: 'running' });
      emit(1, { runPhase: 'idle', backgroundWork: [agent, shell('1')] });
      expect(service.view(finished)).toEqual({ status: 'running', turnStatus: 'running', commandCount: 1 });
      emit(1, { runPhase: 'idle', backgroundWork: [] });
      expect(service.view(finished)).toEqual({ status: 'review' });
    });
    it('reports a live turn, input requests and failures alongside the commands', () => {
      emit(1, { runPhase: 'running', backgroundWork: [shell('1')] });
      expect(service.view(finished)).toMatchObject({ turnStatus: 'running', commandCount: 1 });
      emit(1, { runPhase: 'idle', pendingUserInputRequest: { requestId: 'q' }, backgroundWork: [shell('1')] });
      expect(service.view(finished)).toEqual({ status: 'attention', turnStatus: 'attention', commandCount: 1 });
      emit(1, { runPhase: 'idle', lastError: 'Failed', backgroundWork: [shell('1')] });
      expect(service.view(finished)).toEqual({ status: 'running', turnStatus: 'failed', commandCount: 1 });
    });
    it('ignores hook background flags that only reflect the commands, but not hook-only work', () => {
      snapshots.set(1, { activityStatus: 'idle', actionKind: null, actionLabel: null, backgroundActive: true });
      emit(1, { runPhase: 'idle', backgroundWork: [shell('1')] });
      expect(service.view(finished)).toMatchObject({ turnStatus: 'review', commandCount: 1 });
      snapshots.set(2, { activityStatus: 'idle', actionKind: null, actionLabel: null, backgroundActive: true });
      expect(service.view(session(2, { status: 'active' }))).toEqual({ status: 'running' });
    });
    it('drops commands for stopped and archived sessions and invalidates only on a count or turn change', () => {
      emit(1, { runPhase: 'idle', backgroundWork: [shell('1')] });
      expect(service.view(session(1, { status: 'archived' }))).toEqual({ status: 'archived' });
      expect(service.view(session(1, { status: 'stopped' }))).toEqual({ status: 'done' });
      const revision = navigation.revision;
      emit(1, { runPhase: 'idle', backgroundWork: [shell('1')], tokens: 5 });
      expect(navigation.revision).toBe(revision);
      emit(1, { runPhase: 'idle', backgroundWork: [shell('1'), shell('2')] });
      expect(navigation.revision).toBeGreaterThan(revision);
    });
  });
  it('retains a terminal failure until the next turn, with explicit input taking priority', () => {
    snapshots.set(1, { activityStatus: 'idle', actionKind: null, actionLabel: null, backgroundActive: false, failed: true });
    hooks.emit('status-changed', { sessionId: 1 });
    expect(service.status(session(1))).toBe('failed');
    snapshots.set(1, { activityStatus: 'waiting', actionKind: 'permission', actionLabel: null, backgroundActive: true });
    hooks.emit('status-changed', { sessionId: 1 });
    expect(service.status(session(1))).toBe('attention');
  });
  it('recovers old inactive conversations without completion stamps or history hydration', () => {
    for (const identity of [{ claudeSessionId: 'old' }, { codexSessionId: 'old' }, { piSessionPath: '/old.jsonl' }, { opencodeSessionId: 'old' }]) {
      expect(service.status(session(1, identity))).toBe('done');
      expect(service.status(session(1, { ...identity, hasUnreviewedCompletion: true, lastCompletionAt: '2026-11-15T00:00:00.000Z' }))).toBe('review');
    }
    expect(service.status(session(2, { status: 'active' }))).toBe('done');
    expect(service.status(session(3))).toBe('queued');
    expect(service.status(session(4, { hasUnreviewedCompletion: true, lastCompletionAt: null }))).toBe('done');
    expect(provider.getHistory).not.toHaveBeenCalled();
    expect(provider.getRuntimeState).not.toHaveBeenCalled();
  });
  it('uses the inferred provider for legacy live sessions', () => {
    codex.emit('event', { type: 'run_state', payload: { sessionId: 1, runPhase: 'running' } });
    expect(service.status(session(1, { codexSessionId: 'old' }))).toBe('running');
    expect(service.status(session(1, { activeAgentProvider: 'pi', codexSessionId: 'old' }))).toBe('done');
    hooks.emit('status-changed', { sessionId: 1, provider: 'claude' });
    expect(service.status(session(1, { codexSessionId: 'old' }))).toBe('running');
    hooks.emit('status-changed', { sessionId: 1, provider: 'codex' });
    expect(service.status(session(1, { codexSessionId: 'old' }))).toBe('done');
  });
  it('keeps live work through thousands of quiet session snapshots without repeated invalidations', () => {
    emit(1, { runPhase: 'running' });
    const revision = navigation.revision;
    for (let id = 2; id <= 5000; id++) emit(id, { runPhase: 'idle', canInterrupt: false });
    expect(service.status(session(1, { status: 'active' }))).toBe('running');
    expect(navigation.revision).toBe(revision);
    expect(provider.getHistory).not.toHaveBeenCalled();
    expect(provider.getRuntimeState).not.toHaveBeenCalled();
  });
  it('clears stale activity on teardown and lifecycle changes without hiding live work', () => {
    emit(1, { runPhase: 'running' });
    snapshots.set(1, { activityStatus: 'idle', actionKind: null, actionLabel: null, backgroundActive: true });
    hooks.emit('status-changed', { sessionId: 1 });
    expect(service.status(session(1, { status: 'active' }))).toBe('running');
    snapshots.delete(1); hooks.emit('status-changed', { sessionId: 1 });
    expect(service.status(session(1, { status: 'active' }))).toBe('done');
    emit(2, { runPhase: 'idle', pendingPrompts: [{ id: 'old-queue' }] });
    sessions.emit('session-status-changed', { sessionId: 2, status: 'archived' });
    expect(service.status(session(2, { status: 'active' }))).toBe('done');
    snapshots.set(2, { activityStatus: 'running', actionKind: null, actionLabel: null, backgroundActive: true });
    expect(service.status(session(2, { status: 'stopped' }))).toBe('done');
    expect(service.status(session(2, { status: 'archived', hasUnreviewedCompletion: true }))).toBe('archived');
  });
  it('reports nonselected running and needs-input sessions without reading provider histories or hydrating runtimes', () => {
    snapshots.set(1, {
      activityStatus: 'running',
      actionKind: null,
      actionLabel: null,
      backgroundActive: false,
    });
    snapshots.set(2, {
      activityStatus: 'waiting',
      actionKind: 'permission',
      actionLabel: 'Permission needed',
      backgroundActive: true,
    });
    emit(3, { pendingUserInputRequest: { requestId: 'question' } });
    expect([1, 2, 3].map((id) => service.status(session(id)))).toEqual([
      'running',
      'attention',
      'attention',
    ]);
    expect(provider.getRuntimeState).not.toHaveBeenCalled();
    expect(provider.getHistory).not.toHaveBeenCalled();
    expect(provider.getSnapshot).not.toHaveBeenCalled();
  });
  it('combines bounded provider error/queue state with durable completion and archived history', () => {
    emit(1, { runPhase: 'error', lastError: 'Runtime failed' });
    emit(2, { runPhase: 'idle', pendingPrompts: [{ id: 'queued' }] });
    expect(service.status(session(1))).toBe('failed');
    expect(service.status(session(2))).toBe('queued');
    expect(
      service.status(
        session(3, {
          hasUnreviewedCompletion: true,
          lastCompletionAt: '2026-10-26',
        }),
      ),
    ).toBe('review');
    expect(service.status(session(4, { lastCompletionAt: '2026-10-26' }))).toBe(
      'done',
    );
    expect(service.status(session(1, { status: 'archived' }))).toBe('archived');
    emit(1, { runPhase: 'running', canInterrupt: true, lastError: null });
    expect(service.status(session(1))).toBe('running');
  });
  it('invalidates only changed semantic activity and cleans every listener on teardown', async () => {
    emit(1, { runPhase: 'running', canInterrupt: true });
    const revision = navigation.revision;
    emit(1, {
      runPhase: 'running',
      canInterrupt: true,
      liveItems: ['another token'],
    });
    provider.emit('event', {
      type: 'message_delta',
      payload: { sessionId: 1, text: 'stream' },
    });
    expect(navigation.revision).toBe(revision);
    emit(1, {
      runPhase: 'waiting',
      pendingPermissionRequest: { requestId: 'permission' },
    });
    expect(navigation.revision).toBe(revision + 1);
    hooks.emit('status-changed', { sessionId: 2 });
    const hookRevision = navigation.revision;
    hooks.emit('status-changed', { sessionId: 2 });
    expect(navigation.revision).toBe(hookRevision);
    await module.close();
    expect(provider.listenerCount('event')).toBe(0);
    expect(hooks.listenerCount('status-changed')).toBe(0);
    expect(codex.listenerCount('event')).toBe(0);
    expect(sessions.listenerCount('session-status-changed')).toBe(0);
  });
});
