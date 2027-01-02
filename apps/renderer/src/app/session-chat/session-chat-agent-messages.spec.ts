import { describe, expect, it } from 'vitest';
import type { SessionAgentReference, SessionAgentSender, SessionAgentTurnEntry, SessionChatItem, SessionChatState } from '@elevenex/shared';
import { ChatTranscriptProjection, chatExchanges } from './session-chat-transcript';
import { SessionAgentTurnProjection } from './session-agent-turns';
import { chatTailContext, promptBefore } from './session-chat-tail';
import { chatState } from '../testing/samples';

const idle = chatState();
const running: SessionChatState = { ...idle, phase: 'running', canInterrupt: true };
const fresh = new Set<string>();
const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 10, minute)).toISOString();
const item = (id: string, kind: SessionChatItem['kind'], minute: number, extra: Partial<SessionChatItem> = {}): SessionChatItem => ({
  id, kind, text: id, timestamp: at(minute), toolId: null,
  toolName: null, toolKind: null, input: '', error: false, truncated: false, ...extra,
});
const child = { sessionId: 7, title: 'Review parser', selection: { provider: 'claude' } };
const sender = (extra: Partial<SessionAgentSender> = {}): SessionAgentSender =>
  ({ session: child, purpose: 'message', ...extra });
const message = (id: string, minute: number, extra: Partial<SessionAgentSender> = {}) =>
  item(id, 'user', minute, { text: 'Found the failing case.', sender: sender(extra) });
const call = (id: string, minute: number) => item(id, 'tool_use', minute, { toolId: id, toolKind: 'bash', input: '{"command":"pnpm test"}' });

function collected(id: string, session: SessionAgentReference, assignmentId: number, minute: number, text: string) {
  const entry: SessionAgentTurnEntry = { id, toolId: id, at: at(minute), endedAt: at(minute + 1),
    operation: { type: 'wait', sessions: [session.sessionId] }, result: { session, status: 'completed', assignmentId, detail: text } };
  return [
    item(id, 'tool_use', minute, { toolKind: 'mcp', toolId: id, agent: entry }),
    item(id + '-result', 'tool_result', minute + 1, { toolId: id, agent: {
      ...entry, result: { ...entry.result, reply: { id: id + '-child', text, truncated: false } },
    } }),
  ] as const;
}

describe('agent messages in the conversation', () => {
  const turn = [
    item('prompt', 'user', 0, { text: 'Fix the parser' }),
    call('test', 1),
    item('first', 'assistant', 3, { text: 'Delegated the review.' }),
    // The parent was idle for twenty minutes before the child reported back.
    message('message', 23),
    item('final', 'assistant', 25, { text: 'Applied the fix.' }),
  ];

  it('keeps the previous reply done while an agent-triggered turn starts and reloads', () => {
    const prior = turn.slice(0, 3);
    const wake = message('wake', 23, { startsTurn: true });
    const projection = new ChatTranscriptProjection();
    expect(projection.project(prior, { ...running, awaitingPrompt: true }, fresh)[0]?.status).toBe('done');
    const live = projection.project([...prior, wake, call('fix', 24)], { ...running, activePromptId: wake.id }, fresh);
    expect(live).toMatchObject([
      { id: 'prompt', status: 'done', answer: 'Delegated the review.' },
      { id: 'wake', status: 'live', sender: { session: child }, prompt: 'Found the failing case.', steps: [{ id: 'fix' }] },
    ]);
    const restored = chatExchanges([...prior, wake, turn[4]!], idle, fresh);
    expect(restored).toMatchObject([
      { id: 'prompt', status: 'done' },
      { id: 'wake', status: 'done', answer: 'Applied the fix.' },
    ]);
  });

  it('continue the turn as a quoted event instead of a new prompt', () => {
    const exchanges = chatExchanges(turn, idle, fresh);
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({ id: 'prompt', prompt: 'Fix the parser', answer: 'Applied the fix.', status: 'done' });
    const steps = exchanges[0]!.steps;
    expect(steps.map(step => step.id)).toEqual(['test', 'first', 'message']);
    expect(steps[2]).toMatchObject({
      kind: 'tool', marker: 'event', status: 'done',
      agentReply: { sender: { kind: 'session', session: child }, delivery: 'message', text: 'Found the failing case.', truncated: false },
    });
    // Worked time excludes the wait before the message.
    expect(exchanges[0]!.duration).toBe(5 * 60);
  });

  it('keeps counting a resumed live turn from the work already done', () => {
    const resumed = [...turn.slice(0, 4), call('fix', 24)];
    const [live] = chatExchanges(resumed, running, fresh);
    expect(live).toMatchObject({ id: 'prompt', status: 'live' });
    // Three minutes of work happened before the message at minute 23.
    expect(live!.startedAt).toBe(Date.parse(at(23)) - 3 * 60_000);
  });

  it('keeps the turn live when the engine names the message as its active prompt', () => {
    const exchanges = chatExchanges([...turn.slice(0, 4), item('next', 'user', 30), item('reply', 'assistant', 31)],
      { ...running, activePromptId: 'message' }, fresh);
    expect(exchanges.map(exchange => [exchange.id, exchange.status])).toEqual([['prompt', 'live'], ['next', 'done']]);
  });

  it('quotes each child of a delegation update', () => {
    const update = message('update', 23, { session: { sessionId: 7 }, updates: [
      { session: { sessionId: 7 }, outcome: 'completed', reply: 'All checks pass.' },
      { session: { sessionId: 8 }, outcome: 'failed', reply: 'Tests failed.', truncated: true },
      { session: { sessionId: 9 }, outcome: 'decision' },
    ] });
    const [exchange] = chatExchanges([...turn.slice(0, 3), update], idle, fresh);
    // The latest reply stays the turn's answer; the update follows it as work.
    expect(exchange).toMatchObject({ answer: 'Delegated the review.', answerBeforeStepId: 'update' });
    expect(exchange!.steps.slice(1).map(step => [step.id, step.agentReply?.delivery, step.agentReply?.text, step.agentReply?.truncated]))
      .toEqual([['update', 'completed', 'All checks pass.', false], ['update:1', 'failed', 'Tests failed.', true], ['update:2', 'decision', '', false]]);
    const known: SessionChatState = { ...idle, work: { running: [], recent: [], totalRunning: 0, sessions: [
      { session: child, status: 'completed', detail: '', startedAt: null, endedAt: null },
    ] } };
    const titled = new SessionAgentTurnProjection().project([exchange!], known);
    expect(titled[0]!.steps[1]!.agentReply?.sender).toEqual({ kind: 'session', session: { ...child, taskId: undefined } });
  });

  it('completes a return with the title and the agent of a session that is known', () => {
    const wake = item('wake', 'user', 23, { sender: { session: { sessionId: 7 }, purpose: 'message', startsTurn: true, updates: [
      { session: { sessionId: 7 }, outcome: 'completed', reply: 'Fixed.' }, { session: { sessionId: 8, title: 'Own title' }, outcome: 'failed' }] } });
    const other = { sessionId: 8, taskId: 4, title: 'Another title', selection: { provider: 'codex' } };
    const known: SessionChatState = { ...idle, work: { running: [], recent: [], totalRunning: 0, sessions: [child, other].map(session =>
      ({ session, status: 'completed', detail: '', startedAt: null, endedAt: null })) } };
    const [exchange] = new SessionAgentTurnProjection().project(chatExchanges([wake], idle, fresh), known);
    expect(exchange!.sender).toMatchObject({ session: child, updates: [{ session: child, outcome: 'completed' }, { session: { ...other, title: 'Own title' }, outcome: 'failed' }] });
  });

  it('shows two collected replies once each when a background update echoes one and omits the other', () => {
    const second = { ...child, sessionId: 8, title: 'Review retries' };
    const launch = (session: SessionAgentReference) => {
      const id = 'launch-' + session.sessionId;
      return item(id, 'tool_use', 1, { toolKind: 'mcp', toolId: id, agent: {
        id, at: at(1), endedAt: at(1), operation: { type: 'launch' }, result: { session, status: 'running' },
      } });
    };
    const echo = message('echo', 6, { updates: [
      { session: child, outcome: 'completed', assignmentId: 3, reply: 'ello ello' },
      { session: second, outcome: 'completed', assignmentId: 4 },
      { session: child, outcome: 'completed', assignmentId: 5, reply: 'ello ello' },
    ] });
    const state = { ...running, provider: 'claude' as const };
    const rows = [turn[0]!, launch(child), launch(second),
      ...collected('second', second, 4, 2, 'ello ello'), ...collected('first', child, 3, 4, 'ello ello'), echo];
    const [projected] = new SessionAgentTurnProjection().project(chatExchanges(rows, state, fresh), state);
    expect(projected!.steps.map(step => [step.id, step.agentReply?.text])).toEqual([
      ['launch-7', undefined], ['second-result', 'ello ello'], ['first-result', 'ello ello'], ['echo:2', 'ello ello'],
    ]);
    expect(projected!.steps[0]?.agentBoard).toMatchObject({ agents: [
      { status: 'completed', detail: '' }, { status: 'completed', detail: '' },
    ], waiting: false });
    expect(projected!.steps[0]?.agentBoard?.wait).toBeUndefined();
  });

  it.each([undefined, 'Found the failing'])('fills an earlier completion in place when its excerpt is %s', excerpt => {
    const completed = message('completed', 2, { updates: [
      { session: child, assignmentId: 3, outcome: 'completed', reply: excerpt, ...(excerpt ? { truncated: true } : {}) },
    ] });
    const rows = [turn[0]!, completed];
    const projection = new SessionAgentTurnProjection();
    expect(projection.project(chatExchanges(rows, running, fresh), running)[0]?.steps[0]?.id).toBe('completed');
    const [projected] = projection.project(chatExchanges([
      ...rows, ...collected('wait', child, 3, 3, 'Found the failing case.'),
    ], idle, fresh), idle);
    expect(projected!.steps.filter(step => step.agentReply)).toMatchObject([
      { id: 'completed', kind: 'note', agentReply: { delivery: 'completed', replyId: 'wait-child', text: 'Found the failing case.', truncated: false } },
    ]);
  });

  it('keeps unmatched statuses, ordinary messages and distinct text intact', () => {
    const update = message('update', 4, { updates: [
      { session: child, assignmentId: 3, outcome: 'completed', reply: 'Found another case.' },
      { session: child, outcome: 'completed' },
      { session: child, assignmentId: 3, outcome: 'failed' },
      { session: child, outcome: 'decision' },
    ] });
    const rows = [turn[0]!, ...collected('wait', child, 3, 1, 'Found the failing case.'), update, message('message', 5)];
    const [projected] = new SessionAgentTurnProjection().project(chatExchanges(rows, idle, fresh), idle);
    expect(projected!.steps.filter(step => step.agentReply).map(step => step.id)).toEqual([
      'wait-result', 'update', 'update:1', 'update:2', 'update:3', 'message',
    ]);
  });

  it('continues a compact saved turn until the engine projects it again', () => {
    const reply = item('first', 'assistant', 3, { text: 'Delegated the review.' });
    const compact = item('prompt', 'user', 0, { text: 'Fix the parser', completedTurn: {
      revision: 'a'.repeat(64), endId: 'first', reply: [reply], beforeReply: 1, total: 1,
      counts: { run: 1 }, failures: 0, duration: 180,
    } });
    const [live] = new ChatTranscriptProjection().project([compact, message('message', 23), call('fix', 24)], running, fresh);
    expect(live).toMatchObject({ id: 'prompt', status: 'live', deferredWork: { counts: { run: 1 } } });
    // The latest text stays visible while work continues after it.
    expect(live).toMatchObject({ answer: 'Delegated the review.', answerBeforeStepId: 'message' });
    expect(live!.steps.map(step => step.id)).toEqual(['message', 'fix']);
    expect(live!.startedAt).toBe(Date.parse(at(23)) - 180_000);
  });

  it('still separates a message that is a folded turn of its own', () => {
    const compactMessage = message('message', 23);
    const saved = { ...compactMessage, completedTurn: {
      revision: 'b'.repeat(64), endId: 'final', reply: [turn[4]!], beforeReply: 0, total: 0, counts: {}, failures: 0,
    } };
    const exchanges = chatExchanges([...turn.slice(0, 3), saved], idle, fresh);
    expect(exchanges.map(exchange => [exchange.id, exchange.sender?.purpose])).toEqual([['prompt', undefined], ['message', 'message']]);
  });

  it('reads a harness subagent message like an Elevenex one, linked to its launch card', () => {
    const launch = item('spawn', 'tool_use', 1, { toolId: 'spawn', toolKind: 'task_agent', agent: {
      id: 'spawn', at: at(1), operation: { type: 'native', title: 'Check callbacks', identity: { provider: 'codex', model: 'worker' } },
      result: { agentId: 'child', status: 'running' },
    } });
    const handback = item('handback', 'system', 4, {
      text: 'Received a final response from check\n\n**Ready**.',
      notice: { kind: 'agent', title: 'Received a final response from check', tone: 'info', inbound: { name: 'check', delivery: 'completed' } },
      agent: { id: 'handback', at: at(4), endedAt: at(4), operation: { type: 'native-wait', agents: ['child'] },
        result: { agents: [{ agentId: 'child', status: 'completed', detail: 'Ready.' }] } },
    });
    const encrypted = item('private', 'system', 5, {
      text: 'Received a message from check\n\nThe message body is unavailable.',
      notice: { kind: 'agent', title: 'Received a message from check', tone: 'info', inbound: { name: 'check', delivery: 'message', withheld: true } },
    });
    const [exchange] = chatExchanges([turn[0]!, launch, handback, encrypted], idle, fresh);
    expect(exchange!.steps[1]?.agentReply).toEqual({
      sender: { kind: 'native', title: 'check', agentId: 'child' }, delivery: 'completed', text: '**Ready**.', truncated: false,
    });
    expect(exchange!.steps[2]?.agentReply).toMatchObject({ sender: { title: 'check' }, delivery: 'message', text: '', withheld: true });
    const [projected] = new SessionAgentTurnProjection().project([exchange!], { ...idle, nativeAgentInspection: true });
    // The reply names the agent as its card does and opens the same inspector.
    expect(projected!.steps[1]?.agentReply?.sender).toEqual({
      kind: 'native', title: 'Check callbacks', agentId: 'child',
      selection: { provider: 'codex', model: 'worker' }, target: { kind: 'native', agentId: 'child' },
    });
    expect(projected!.steps[0]?.agentBoard?.agents[0]).toMatchObject({ status: 'completed', detail: 'Ready.' });
  });

  it('drops the repeated task label from a harness task notice', () => {
    const notice = (id: string, text: string, name?: string) => item(id, 'system', 4, {
      text, notice: { kind: 'agent', title: 'Agent finished', tone: 'success', inbound: { delivery: 'completed', ...(name ? { name } : {}) } },
    });
    const [exchange] = chatExchanges([turn[0]!, notice('done', 'Agent finished\n\nReview callbacks\nAll green', 'Review callbacks')], idle, fresh);
    expect(exchange!.steps[0]?.agentReply).toMatchObject({ sender: { title: 'Review callbacks' }, text: 'All green' });
    const plain = chatExchanges([turn[0]!, item('skill', 'system', 4, { text: 'Loaded skill checks', notice: { kind: 'skill', title: 'Loaded skill checks', tone: 'info' } })], idle, fresh);
    expect(plain[0]!.steps[0]?.agentReply).toBeUndefined();
  });

  it('keep the requested prompt as the owner of history and tail context', () => {
    expect(promptBefore(turn, turn.length)?.id).toBe('prompt');
    const context = chatTailContext(turn);
    expect(context[0]?.id).toBe('prompt');
    expect(context.at(-1)?.id).toBe('final');
  });
});
