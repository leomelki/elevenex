import type {
  DelegatedSessionWork, SessionAgentOperation, SessionAgentReference, SessionAgentTurnEntry,
  SessionChatItem, SessionChatState, WorkspaceSession,
} from '@elevenex/shared';
import { previewChatState, type SessionChatFixture } from './session-chat-fixture';

/** `resumed` and `messages` continue the settled turn with messages from its agents. */
export type DelegationScene = 'starting' | 'running' | 'waiting' | 'reply' | 'settled' | 'resumed' | 'messages' | 'failed' |
  'harnesses' | 'antigravity' | 'native' | 'native-done';

type RecordFactory = (id: string, kind: SessionChatItem['kind'], text: string, extra?: Partial<SessionChatItem>) => SessionChatItem;
type Tool = (id: string, operation: SessionAgentOperation, result?: SessionAgentTurnEntry['result']) => SessionChatItem;

/** A Codex parent whose turn spawns, messages, waits for and closes native agents. */
const mapReport = 'Only `createCheckout()` awaits `mockServer.ready()`. Three helpers start a checkout without waiting:\n\n' +
  '- `tests/helpers/cart.ts` — `seedCart()` posts to `/cart` immediately.\n' +
  '- `tests/helpers/session.ts` — `resumeSession()` reads `/session` before the server listens.\n' +
  '- `tests/checkout.retry.ts` — the retry case reuses a stale port from the previous run.\n\n' +
  'Each one races the server start. On CI the first request usually lands before `listen()` resolves, ' +
  'which matches the `ECONNREFUSED` in the failed runs.\n\n' +
  'Moving the `await mockServer.ready()` into the shared `beforeEach` covers all three.';

function seedNative(chat: SessionChatFixture, done: boolean, record: RecordFactory, tool: Tool, at: (age?: number) => string): readonly WorkspaceSession[] {
  const codex = { provider: 'codex', model: 'gpt-5.3-codex', effort: 'high' };
  const spawn = (id: string, title: string, agentId: string, status: 'running' | 'error' | 'completed', detail?: string) =>
    tool(id, { type: 'native', title, identity: codex }, { agentId, status, ...(detail ? { detail } : {}) });
  const items = [
    record('native-prompt', 'user', 'Find why the checkout test flakes. Split the reading across agents.'),
    record('native-commentary', 'assistant', 'I’ll have three agents read in parallel and close any that stop being useful.', { assistantPhase: 'commentary' }),
    spawn('spawn-map', 'Map checkout sessions', 'thread-map', 'running'),
    spawn('spawn-logs', 'Scan CI logs', 'thread-logs', 'error', 'Could not read ci/logs/run-8812.txt: file too large (48 MB)'),
    spawn('spawn-history', 'Check flaky history', 'thread-history', 'running'),
    tool('send-map', { type: 'message', agents: ['thread-map'], message: 'Also list every place the mock server is awaited.' },
      { agentId: 'thread-map', delivery: 'accepted' }),
    tool('close-history', { type: 'stop', agents: ['thread-history'] }, { agentId: 'thread-history', status: 'stopped' }),
    // Codex can save a child's message with an encrypted body; only its sender is readable.
    record('map-private', 'system', 'Received a message from map\n\nThe message body is unavailable.', {
      notice: { kind: 'agent', title: 'Received a message from map', tone: 'info',
        inbound: { name: 'map', agentId: 'thread-map', delivery: 'message', withheld: true } },
    }),
    tool('wait-map', { type: 'native-wait', agents: ['thread-map'] }, done
      ? { agents: [{ agentId: 'thread-map', status: 'completed', detail: 'Only createCheckout() awaits mockServer.ready().' }] } : undefined),
    ...(done ? [record('map-handback', 'system', 'Received a final response from map\n\n' + mapReport, {
      notice: { kind: 'agent', title: 'Received a final response from map', tone: 'info',
        inbound: { name: 'map', agentId: 'thread-map', delivery: 'completed' } },
      agent: { id: 'map-handback', at: at(), endedAt: at(), operation: { type: 'native-wait', agents: ['thread-map'] },
        result: { agents: [{ agentId: 'thread-map', status: 'completed', detail: 'Only createCheckout() awaits mockServer.ready().' }] } },
    })] : []),
    ...(done ? [record('native-reply', 'assistant', 'The flake comes from helpers that start checkout before the mock server is ready.',
      { assistantPhase: 'final', timestamp: at() })] : []),
  ];
  chat.agentPages.clear();
  chat.agentPages.set('thread-logs', { status: 'error', history: 'partial', title: 'Scan CI logs', model: codex.model,
    prompt: 'Check the failed checkout runs in CI.', before: null, items: [
    record('logs-list', 'tool_use', '', { toolId: 'logs-list', toolName: 'Bash', toolKind: 'bash', input: '{"command":"ls ci/logs"}' }),
    record('logs-list-result', 'tool_result', 'run-8811.txt\nrun-8812.txt', { toolId: 'logs-list' }),
    record('logs-error', 'error', 'Could not read ci/logs/run-8812.txt: file too large (48 MB)'),
  ] });
  chat.agentPages.set('thread-history', { status: 'stopped', title: 'Check flaky history', before: null, context: null,
    model: codex.model, prompt: 'Find when the checkout test started failing.', items: [], availability: 'unavailable',
    reportedMessage: { text: 'The flake started with the mock server upgrade in October.', truncated: false } });
  chat.agentPages.set('thread-map', { status: done ? 'completed' : 'running', title: 'Map checkout sessions',
    before: null, model: codex.model, prompt: 'Trace how the checkout tests start the mock server.',
    items: [record('map-read', 'tool_use', '', { toolId: 'map-read', toolName: 'Read', toolKind: 'read', input: '{"file_path":"tests/checkout.ts"}' })] });
  chat.seed(101, { items, state: { ...previewChatState(), provider: 'codex', providerLocked: true, model: codex.model,
    nativeAgentInspection: true, phase: done ? 'idle' : 'running', canInterrupt: !done,
    ...(!done ? { activePromptId: items[0]!.id } : {}), work: { running: done ? [] : [{
      id: 'subagent:thread-map', kind: 'agent', agentId: 'thread-map', title: 'Map checkout sessions',
      status: 'running', detail: 'Reading tests/checkout.ts', startedAt: at(205000), stoppable: true, background: true, inspectable: true,
    }], recent: [], totalRunning: done ? 0 : 1 } } });
  return [{ id: 101, taskId: 11, name: 'Find the checkout flake', provider: 'codex', status: done ? 'done' : 'running', updatedAt: at() }];
}

const review = { sessionId: 202, taskId: 11, title: 'Review the retry boundary', selection: { provider: 'codex', model: 'GPT-6', effort: 'high' } };
const tests = { sessionId: 203, taskId: 11, title: 'Write regression tests', selection: { provider: 'codex', model: 'GPT-6', effort: 'medium' } };
const docs = { sessionId: 204, taskId: 11, title: 'Check provider documentation', selection: { provider: 'pi', model: 'Sonnet', effort: 'low' } };
const openCode = { sessionId: 205, taskId: 11, title: 'Check the provider fallback path for retried payments and delayed callback receipts', selection: { provider: 'opencode', model: 'openrouter/anthropic/claude-sonnet', effort: 'high' } };
const reply = 'Both requests can reach the provider before the original check records the claim.\n\n' +
  '### What I checked\n\n- The retry key stays stable while a pending request is owned.\n' +
  '- Delayed successes preserve the existing claim.\n- Conflicting requests now share the same result.\n\n' +
  'The new regression covers two requests entering the boundary at the same time.';

export function seedDelegation(chat: SessionChatFixture, scene: DelegationScene): readonly WorkspaceSession[] {
  // A resumed turn settled twenty minutes before its agents reported back.
  const resumed = scene === 'resumed' || scene === 'messages';
  const later = (age = 0) => new Date(Date.now() - age).toISOString();
  const now = Date.now() - (resumed ? 20 * 60_000 : 0), at = (age = 0) => new Date(now - age).toISOString();
  const done = scene === 'settled' || scene === 'messages', incoming = done || resumed || scene === 'reply';
  const waiting = scene === 'waiting';
  const started = scene !== 'starting';
  const failed = scene === 'failed';
  const record = (id: string, kind: SessionChatItem['kind'], text: string, extra: Partial<SessionChatItem> = {}): SessionChatItem => ({
    id, kind, text, toolId: null, toolName: null, toolKind: null, input: '', timestamp: at(240_000),
    truncated: false, error: false, ...extra,
  });
  const tool = (id: string, operation: SessionAgentOperation, result?: SessionAgentTurnEntry['result']): SessionChatItem => {
    const agent = { id, toolId: id, at: at(started ? 205_000 : 1500), operation,
      ...(result ? { result, endedAt: at(operation.type === 'wait' ? 1000 : 200_000) } : {}) };
    return record(id, 'tool_use', '', { agent, toolId: id, toolName: 'MCP', toolKind: 'mcp' });
  };
  if (scene === 'native' || scene === 'native-done') return seedNative(chat, scene === 'native-done', record, tool, at);
  const nativeTitle = 'Audit the callback paths';
  const batch = scene === 'antigravity';
  const parent = { sessionId: 101, taskId: 11, title: 'Coordinate the retry fix',
    selection: batch ? { provider: 'antigravity', model: 'Gemini' } : { provider: 'claude', model: 'Opus', effort: 'high' } };
  chat.agentPages.set('native-inspect', { title: nativeTitle, model: 'Sonnet', ...(batch ? {
    model: null, status: 'unavailable', history: 'partial', before: null, context: null, prompt: 'Audit the callback paths.',
    items: [record('batch-update', 'assistant', 'The callback preserves the original retry key.')],
  } : {}) });
  const launch = (session: SessionAgentReference, accepted: boolean) =>
    tool('launch-' + session.sessionId, { type: 'launch', title: session.title, identity: session.selection, requestId: 'start-' + session.sessionId },
      accepted ? { session, status: 'running', delivery: 'accepted' } : undefined);
  const childWork = (session: SessionAgentReference, status: DelegatedSessionWork['status'], detail: string): DelegatedSessionWork =>
    ({ session, status, detail, startedAt: at(200_000),
      endedAt: status === 'completed' || status === 'error' ? at(6000) : null, toolUses: 17, tokens: 18520 });
  const wait = tool('wait-reply', { type: 'wait', sessions: [202, 203] },
    incoming ? { session: review, assignmentId: 30, status: 'completed',
      detail: 'Both requests could reach the provider before the original claim.', event: 'completed' } : undefined);
  const call = wait.agent!;
  const returned = { ...call, result: { ...call.result, session: review, status: 'completed' as const,
    reply: { id: 'review-reply', text: reply, truncated: false, changes: { total: 1, files: [{ path: 'src/payments/retry-claims.spec.ts', status: 'M' as const, add: 18, del: 2 }] } } } };
  const messageId = '00000000-0000-4000-8000-000000000001';
  const items = [
    record('delegation-prompt', 'user', 'Find the race in payment retries and add coverage for concurrent requests.'),
    record('delegate-commentary', 'assistant', 'I’ll trace the claim flow and ask another agent to check the edge cases.', { assistantPhase: 'commentary' }),
    launch(review, started),
    ...(started ? [
      launch(tests, true),
      tool('spawn-native', { type: 'native', title: nativeTitle, message: 'Explore' },
        { agentId: 'native-inspect', status: batch ? 'unavailable' : 'completed', detail: 'The callback preserves the original retry key.' }),
      ...(scene === 'harnesses' ? [launch(docs, true), launch(openCode, true)] : []),
      tool('message-review', { type: 'message', sessions: [202], message: 'Check delayed provider responses too.' },
        { session: review, messageId, delivery: 'queued' }),
      wait,
    ] : []),
    ...(incoming ? [record('wait-reply-result', 'tool_result', '', { toolId: call.toolId ?? null, agent: returned, timestamp: at(1000) })] : []),
    ...(done || resumed ? [record('parent-reply', 'assistant', 'The atomic claim now protects both requests. The two concurrent-request regressions pass.',
      { assistantPhase: 'final', timestamp: at() })] : []),
    ...(resumed ? [
      record('tests-update', 'user', 'Session #203: completed. Assignment #31.', { timestamp: later(150_000), sender: {
        session: { sessionId: tests.sessionId }, purpose: 'message', updates: [
          { session: { sessionId: tests.sessionId }, outcome: 'completed', assignmentId: 31,
            reply: 'Both concurrent-request regressions pass. I also covered a delayed provider success after the claim expires.' },
          // A completion dispatched around the wait can report the same assignment without an excerpt.
          { session: { sessionId: review.sessionId }, outcome: 'completed', assignmentId: 30 },
        ],
      } }),
      record('docs-message', 'user', 'The provider keeps idempotency keys for **24 hours**, so the claim can expire with them.',
        { timestamp: later(120_000), sender: { session: docs, purpose: 'message', messageId: '00000000-0000-4000-8000-000000000002' } }),
      // The harness's own subagent reports back in the same form as an Elevenex session.
      record('native-handback', 'system', 'Received a final response from audit\n\nBoth callback paths reuse the **original retry key**. ' +
        'The webhook handler reads it from the stored claim, and the polling fallback passes it through `confirmPayment()`.', {
        timestamp: later(100_000),
        notice: { kind: 'agent', title: 'Received a final response from audit', tone: 'info',
          inbound: { name: 'audit', agentId: 'native-inspect', delivery: 'completed' } },
        agent: { id: 'native-handback', at: later(100_000), endedAt: later(100_000), operation: { type: 'native-wait', agents: ['native-inspect'] },
          result: { agents: [{ agentId: 'native-inspect', status: 'completed', detail: 'Both callback paths reuse the original retry key.' }] } },
      }),
      record('claim-read', 'tool_use', '', { timestamp: later(90_000), toolId: 'claim-read', toolName: 'Read', toolKind: 'read',
        input: '{"file_path":"src/payments/retry-claims.ts"}' }),
      record('claim-read-result', 'tool_result', 'export const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;', { timestamp: later(80_000), toolId: 'claim-read' }),
      ...(scene === 'messages' ? [record('parent-follow-up', 'assistant',
        'Both agents confirmed the fix. The claim already expires with the provider’s 24-hour key, so no change is needed.',
        { assistantPhase: 'final', timestamp: later(30_000) })] : []),
    ] : []),
  ];
  const sessions = started ? [
    { ...childWork(review, incoming ? 'completed' : failed ? 'error' : 'running', incoming ? 'Two requests can race before the original claim.' : failed ? 'The harness reached its rate limit. Try again when capacity is available.' : 'Reading retry-claims.ts'), ...(incoming ? { delivered: [messageId] } : {}) },
    childWork(tests, waiting ? 'waiting' : done || resumed ? 'completed' : 'running', waiting ? 'Choose how long the retry claim should remain valid.' : done || resumed ? 'Both concurrent-request regressions pass.' : 'Running the concurrency tests'),
    childWork(docs, 'completed', 'Confirmed the provider retains keys for 24 hours.'),
    ...(scene === 'harnesses' ? [childWork(openCode, 'running', 'Reading the provider fallback')] : []),
  ] : [];
  const base = previewChatState();
  chat.seed(101, { items, state: { ...base, provider: parent.selection.provider, providerLocked: true, model: parent.selection.model, nativeAgentInspection: true,
    phase: done ? 'idle' : 'running', canInterrupt: !done, ...(!done && !resumed ? { activePromptId: items[0]!.id } : {}),
    work: { running: [], totalRunning: 0, recent: started ? [{ id: 'native:done', kind: 'finished', tone: batch ? 'info' : 'success', title: nativeTitle,
      detail: 'The callback preserves the original retry key.', agentId: 'native-inspect', agentStatus: batch ? 'unavailable' : 'completed', ...(batch ? {} : { model: 'Sonnet' }),
      at: at(5000) }] : [],
    sessions },
  } });
  const brief = 'Trace the retry claim from the request to the provider callback.\n\n' +
    'Reproduce two calls with the same idempotency key. Inspect when the claim is written, confirm which call owns it, and include delayed successes in the checks.\n\n' +
    'Report what you find, the smallest safe change, and how to verify it. Coordinate edits with the other agent working on regression coverage.';
  const child = (ref: SessionAgentReference, state: Partial<SessionChatState>, isReview = false) => {
    const assignment = record('child-brief-' + ref.sessionId, 'user', isReview ? [brief, brief, brief].join('\n\n') : brief,
      { sender: { session: parent, purpose: 'assignment' } });
    const childItems = [assignment];
    if (isReview && incoming) {
      childItems.push(record('child-progress', 'assistant', 'I’ll trace the claim path first.', { assistantPhase: 'commentary' }));
      childItems.push(record('child-message', 'user', 'Check delayed provider responses too.', { sender: { session: parent, purpose: 'message', messageId } }));
      childItems.push(record('review-reply', 'assistant', reply, { assistantPhase: 'final' }));
    }
    chat.seed(ref.sessionId, { items: childItems, state: { ...base, provider: ref.selection?.provider ?? base.provider,
      model: ref.selection?.model ?? null, providerLocked: true,
      delegation: { parent, selection: ref.selection, ...(isReview && !incoming ? { parentWaiting: true } : {}),
        ...(isReview && incoming ? { returns: [{ itemId: 'review-reply', recipient: parent, at: at() }] } : {}) }, ...state,
    } });
  };
  child(review, { phase: incoming ? 'idle' : 'running', canInterrupt: !incoming }, true);
  child(tests, { phase: waiting ? 'waiting' : 'running', canInterrupt: true,
    permission: waiting ? { id: 'agent-approval', title: 'Run payment regression tests', description: 'The test command needs your approval.',
      input: '{"command":"pnpm test retry-claims --runInBand"}', allowAlways: false } : null });
  child(docs, { phase: 'idle' });
  if (scene === 'harnesses') child(openCode, { provider: 'opencode', model: openCode.selection.model, phase: 'running', canInterrupt: true });
  const parentRow: WorkspaceSession = { id: 101, taskId: 11, name: parent.title, provider: parent.selection.provider, status: done ? 'done' : 'running', updatedAt: later(),
    ...(started ? { childSummary: { status: waiting ? 'attention' : failed ? 'failed' : 'running', count: waiting || failed || incoming ? 1 : 2 },
      activeChildAgents: incoming || failed ? [203] : [202, 203] } : {}) };
  return [parentRow, ...sessions.map(({ session, status, detail }): WorkspaceSession => ({
    id: session.sessionId, taskId: 11, name: session.title ?? 'Agent session', provider: session.selection?.provider ?? 'codex',
    status: status === 'waiting' ? 'attention' : status === 'completed' ? 'done' : status === 'error' ? 'failed' : 'running',
    parentSessionId: 101, delegatedBy: parent, agentSelection: session.selection, delegationDetail: detail, updatedAt: later(),
  }))];
}
