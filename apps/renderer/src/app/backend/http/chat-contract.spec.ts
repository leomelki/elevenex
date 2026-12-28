import type { SessionChatPage, SessionChatState } from '@elevenex/shared';
import { conditionalChatRows, createChatCacheProof, parseChatCacheProof } from '@elevenex/shared';
import {
  parseAgentEntry, parseChangeSummary, parseChangesPage, parseChatAction, parseChatAgentPage, parseChatCatalog, parseChatPage,
  parseChatSlashReply, parseChatState, parsePresetDefault, parseTurnWorkPage,
} from '@elevenex/shared/backend-http';
import { describe, expect, it } from 'vitest';
import { chatItem, chatPage, chatState } from '../../testing/samples';

/** What the engine says is taken apart field by field, so that nothing unknown reaches the views. */
const at = '2026-11-14T12:00:00.000Z', revision = 'a'.repeat(64);
const page = (patch: object = {}) => parseChatPage({ ...chatPage(), ...patch }, 1, 2);
const row = (patch: object) => page({ items: [{ ...chatItem('row', 'assistant', 'Reply'), ...patch }] }).items[0];
const state = (patch: object = {}) => parseChatState({ ...chatState(), ...patch }, 2, 1);
/** Each of these on its own makes the value unusable. */
function refuses<T extends object>(parse: (value: T) => unknown, base: T, bad: readonly object[]): void {
  expect(() => parse(base)).not.toThrow();
  for (const patch of bad) expect(() => parse({ ...base, ...patch }), JSON.stringify(patch).slice(0, 120)).toThrow();
}

describe('what a window asks a conversation to do', () => {
  it('sends the fields of each action and nothing else', () => {
    const preset = { id: 'deep', name: 'Deep work', provider: 'codex', model: null, reasoning: null, fast: false, expectedRevision: revision };
    for (const action of [
      { type: 'mark-seen', completionAt: at }, { type: 'send', text: 'compare', queue: false, sessionIds: [12, 13] },
      { type: 'reorder-queue', ids: ['b', 'a'] }, { type: 'send-again', id: 'lost' }, { type: 'steer-queued', id: 'a' },
      { type: 'edit-prompt', itemId: 'user:1', text: 'Revised', revision }, { type: 'provider', provider: 'claude', expectedProvider: 'codex' },
      { type: 'stop-background', id: 'subagent:a' }, { type: 'background-agent', id: 'child' }, { type: 'answer', id: 'ask', answers: { q: ['yes'] } },
      { type: 'reasoning', effort: null }, { type: 'fast', enabled: true }, { type: 'preset-reorder', ids: ['deep', 'quick'], expectedRevision: revision },
      { type: 'preset-update', ...preset }, { type: 'preset-restore', ...preset, position: 0, defaultProvider: 'codex', defaultIds: ['deep'] },
      { type: 'preset-delete', id: 'deep', expectedRevision: revision }, { type: 'preset-default', id: 'deep', expectedProvider: 'codex', expectedRevision: revision },
    ]) expect(parseChatAction({ ...action, private: 'discard' })).toEqual(action);
  });

  it('does not send what the engine could not understand', () => {
    for (const action of [
      { type: 'shell', command: 'anything' }, { type: 'mark-seen', completionAt: 'yesterday' },
      { type: 'send', text: '', queue: false }, { type: 'send', text: 'x'.repeat(64_001), queue: false }, { type: 'send', text: 'a', queue: false, sessionIds: [12, 12] },
      { type: 'reorder-queue', ids: ['a', 'a'] }, { type: 'permission', id: 'id', decision: 'yes' }, { type: 'stop-background', id: 'shell' },
      { type: 'background-agent', id: '../other' }, { type: 'edit-prompt', itemId: 'user:1', text: ' ', revision },
      { type: 'preset-reorder', ids: ['deep', 'deep'], expectedRevision: revision }, { type: 'preset-default', id: 'deep', expectedProvider: 'codex' },
      { type: 'save-preset', id: 'new', name: ' ', expectedProvider: 'codex', provider: 'codex', model: null, reasoning: null, fast: false },
    ]) expect(() => parseChatAction(action), JSON.stringify(action).slice(0, 120)).toThrow();
  });
});

describe('the state of a conversation', () => {
  it('has every field, and drops what it does not know', () => {
    const full = chatState({
      phase: 'running', activePromptId: 'prompt', queueHeld: 'failed', canInterrupt: true,
      queue: [{ id: 'q1', text: 'Next' }], undelivered: [{ id: 'lost', text: 'Lost', state: 'unconfirmed', reason: 'Elevenex was closed.' }],
      dispatchingPrompts: [{ id: 'q0', text: 'Now', timestamp: at }],
      question: { id: 'ask', message: 'Allow?', url: null, questions: [], decision: { kind: 'confirm', title: 'Allow?', source: 'Computer use', description: '' } },
      presets: [{ id: 'deep', name: 'Deep work', provider: 'codex', providerLabel: 'Codex', model: 'gpt', modelLabel: 'GPT', reasoning: 'high', fast: true }],
      planUsage: { provider: 'codex', planName: 'Plus', status: 'warning', updatedAt: at, windows: [{ id: 'primary', label: '5-hour limit', remainingPercentage: 12, resetsAt: 1_793_368_800 }] },
      work: { totalRunning: 1, running: [{ id: 'task:shell', kind: 'task', title: 'pnpm test', detail: '', startedAt: at, stoppable: true, background: true, status: 'running' }],
        recent: [{ id: 'hook:1', kind: 'hook', tone: 'danger', title: 'Hook failed', detail: 'exit 2', at: null }] },
    });
    const noisy = structuredClone(full) as SessionChatState & { secret?: string };
    noisy.secret = 'discard';
    expect(state(noisy)).toEqual(full);
    for (const name of Object.keys(chatState())) expect(() => state({ [name]: undefined }), name).toThrow();
  });

  it('refuses a state that contradicts itself', () => {
    refuses(state, chatState(), [
      { activePromptId: 'prompt' }, { queueHeld: 'later' }, { unseenCompletionAt: 'bad' }, { canSteer: 'false' }, { controls: { plan: true } },
      { undelivered: [{ id: 'lost', text: '', state: 'sent', reason: '' }] },
      { planUsage: { provider: 'claude', planName: null, status: 'available', updatedAt: at, windows: [{ id: 'a', label: 'a', remainingPercentage: 101, resetsAt: null }] } },
      { work: { totalRunning: 1, recent: [], running: [{ id: 'shell', kind: 'task', title: '', detail: '', startedAt: null, stoppable: true, background: true, status: 'running' }] } },
    ]);
  });

  it('only carries a pending Full auto restriction for a live Codex turn', () => {
    const active = { phase: 'running', canInterrupt: true, permissionMode: 'auto', fullAutoUntilTurnEnd: true };
    expect(state(active).fullAutoUntilTurnEnd).toBe(true);
    expect(state({ ...active, phase: 'waiting' }).fullAutoUntilTurnEnd).toBe(true);
    expect(state().fullAutoUntilTurnEnd).toBeUndefined();
    for (const invalid of [{ phase: 'idle' }, { fullAutoUntilTurnEnd: 'true' }, { provider: 'claude' }, { permissionMode: 'bypassPermissions' }])
      expect(() => state({ ...active, ...invalid })).toThrow();
  });

  it('names the conversations that got work once each, and never itself', () => {
    const child = { session: { sessionId: 3, taskId: 1, title: 'Review' }, status: 'waiting', detail: 'Choose a timeout', startedAt: at, endedAt: null };
    const work = (sessions: readonly object[]) => state({ work: { running: [], recent: [], totalRunning: 0, sessions, totalSessionsRunning: 1 } });
    expect(work([child]).work.sessions?.[0]?.session.sessionId).toBe(3);
    expect(() => work([child, child])).toThrow();
    expect(() => work([{ ...child, session: { ...child.session, sessionId: 2 } }])).toThrow();
  });
});

describe('rows of a conversation', () => {
  it('keeps to what each kind of row can have', () => {
    const sender = { session: { sessionId: 3 }, purpose: 'message' }, notice = { kind: 'skill', title: 'Loaded skill checks', tone: 'info' };
    expect(row({ assistantPhase: 'commentary' })?.assistantPhase).toBe('commentary');
    expect(row({ kind: 'system', notice: { ...notice, extra: 1 } })?.notice).toEqual(notice);
    expect(row({ kind: 'user', editable: true })?.editable).toBe(true);
    expect(row({ kind: 'user', mentions: [{ sessionId: 12, title: 'Other work', path: '/private' }] })?.mentions).toEqual([{ sessionId: 12, title: 'Other work' }]);
    expect(row({ kind: 'tool_result', execution: { exitCode: 1, expectedExit: true, private: 1 } })?.execution).toEqual({ exitCode: 1, expectedExit: true });
    expect(row({ textSource: { revision, total: 650_000, extra: 1 } })?.textSource).toEqual({ revision, total: 650_000 });
    for (const bad of [
      { kind: 'user', assistantPhase: 'final' }, { kind: 'user', notice }, { editable: true }, { kind: 'user', sender, editable: true }, { mentions: [{ sessionId: 12, title: 'A' }] },
      { textSource: { revision, total: 1 } }, { kind: 'tool_result', textSource: { revision, total: 650_000 } }, { kind: 'tool_result', execution: { exitCode: 0.5 } },
      { kind: 'tool_use', agent: { id: 'another', at, operation: { type: 'wait', sessions: [3] } } },
    ]) expect(() => row(bad), JSON.stringify(bad).slice(0, 120)).toThrow();
  });

  it('is a page of the conversation that was asked for, which may be long only when it opens', () => {
    const many = Array.from({ length: 320 }, (_, index) => chatItem(String(index), 'assistant', 'Reply'));
    refuses(page, {}, [{ taskId: 3 }, { cursor: 'x'.repeat(201) }, { next: 7 }, { leadingPrompt: chatItem('a', 'assistant') }, { items: many }]);
    const opening = (patch: Partial<SessionChatPage>) => parseChatPage(chatPage(patch), 1, 2, true);
    expect(opening({ items: many }).items).toHaveLength(320);
    refuses(opening, { items: many }, [{ reset: false }, { items: Array(2049).fill(many[0]) }, { items: Array(81).fill(chatItem('a', 'user')) }]);
  });

  it('takes rows from the cache only where the window said that it has them', async () => {
    const digest = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const rows = Array.from({ length: 820 }, (_, index) => chatItem('private-' + index, 'assistant', 'private text'));
    const proof = (await createChatCacheProof(rows, digest))!;
    expect(proof.length).toBeLessThanOrEqual(4096);
    expect(proof).not.toContain('private');
    const reply = { ...chatPage({ cacheVersion: 1 }), ...await conditionalChatRows(rows, parseChatCacheProof(proof), digest) };
    const read = (value: object) => parseChatPage(value, 1, 2, true, proof);
    expect(read(reply)).toMatchObject({ items: [], reuse: [{ at: 0, from: 0, count: 820 }] });
    expect(() => parseChatPage(reply, 1, 2, true)).toThrow();
    refuses(read, reply, [{ reset: false }, { reuse: [{ at: 1, from: 0, count: 820 }] }, { reuse: [{ at: 0, from: 0, count: 821 }] }, { reuse: [{ at: 0, from: 0, count: 819, append: 'more' }] }]);
    for (const malformed of [proof + '\n', '2_' + proof.slice(2), '1_2049.0.' + revision]) expect(parseChatCacheProof(malformed)).toBeUndefined();
  });

  it('shows a message of another agent inside of a turn, but no assignment, which begins one', () => {
    const read = { requestId: 'read', taskId: 1, sessionId: 2, turnId: 'prompt', revision, offset: 0 };
    const message = (purpose: string) => ({ ...read, total: 1, nextOffset: null, timeline: [{ ...chatItem('continued', 'user', 'Ready'), sender: { session: { sessionId: 3 }, purpose } }] });
    expect(parseTurnWorkPage(message('message'), read).timeline).toHaveLength(1);
    expect(() => parseTurnWorkPage(message('assignment'), read)).toThrow();
  });
});

describe('other answers about a conversation', () => {
  it('belong to what was asked for', () => {
    const slash = { taskId: 1, sessionId: 2, provider: 'codex', items: [{ label: '/review', token: '$review', kind: 'skill', description: 'Review changes' }] };
    refuses(value => parseChatSlashReply(value, { taskId: 1, sessionId: 2, provider: 'codex' }), slash, [{ provider: 'pi' }, { items: [...slash.items, ...slash.items] }, { items: [{ ...slash.items[0], token: '/review\nmore' }] }]);
    const catalog = { provider: 'claude', label: 'Claude Code', models: [{ id: 'sonnet', label: 'Sonnet', reasoningEfforts: ['high'], supportsFastMode: false }], model: 'sonnet', reasoning: 'high', fast: false, reasoningAvailable: true, fastAvailable: false, error: null };
    refuses(value => parseChatCatalog(value, 'claude'), catalog, [{ provider: 'codex' }, { model: 'missing' }, { fast: true }, { reasoning: 'invented' }]);
    refuses(parsePresetDefault, { id: 'deep', provider: 'codex', defaultIds: ['deep'], revision }, [{ revision: 'bad' }, { defaultIds: ['deep', 'deep'] }, { id: 'missing' }]);
    const agent = { agentId: 'child', title: 'Review', status: 'interrupted', prompt: '', model: null, context: { tokens: 100, limit: 200, percentage: 50 }, items: [], before: null, availability: 'available', message: '' };
    expect(parseChatAgentPage({ ...agent, privatePath: '/hidden' }, 'child')).toEqual(agent);
    refuses(value => parseChatAgentPage(value, 'child'), agent, [{ agentId: 'other' }, { status: 'success' }, { title: undefined }, { history: 'complete' }]);
    expect(parseAgentEntry({ id: 'send', at, operation: { type: 'message', agents: ['thread-1'], message: 'More' }, result: { agentId: 'thread-1', delivery: 'accepted' } }, false))
      .toMatchObject({ operation: { agents: ['thread-1'] }, result: { agentId: 'thread-1' } });
  });

  it('count the changes of a reply and keep their lines as text', () => {
    const file = { path: 'new.txt', status: 'A', add: 1, del: 0 };
    const changes = { turnId: 'reply', revision, offset: 0, total: 1, files: [file], nextOffset: null, content: { path: 'new.txt', nextOffset: null, lines: [{ id: 'line', kind: 'add', newNumber: 1, text: '<script>inert</script>' }] } };
    expect(parseChangesPage(changes, 'reply', 'new.txt')).toEqual(changes);
    refuses(value => parseChangesPage(value, 'reply', 'new.txt'), changes, [{ turnId: 'other' }, { revision: 'bad' }, { nextOffset: 0 }, { content: { ...changes.content, path: 'other.txt' } }]);
    expect(parseChangeSummary({ total: 5000, files: [file], secret: 'discard' })).toEqual({ total: 5000, files: [file] });
    expect(() => parseChangeSummary({ total: 1, files: [{ ...file, add: -1 }] })).toThrow();
  });
});
