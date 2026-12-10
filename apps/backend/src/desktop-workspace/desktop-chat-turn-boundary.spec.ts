import type { SessionChatItem } from '@elevenex/shared';
import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';
import type { TurnChangeDetails } from '../agent-runtime/turn-change-stats.js';
import {
  DELEGATION_UPDATE_GUIDANCE, DELEGATION_UPDATE_HEADER, delegationDecisionLine, delegationOutcomeLine,
  markSessionAgentTurn, sessionAgentPrompt, splitSessionAgentPrompt,
} from '../sessions/session-agent-message.js';
import { combineTurnCaptures, prepareTurnChanges } from './desktop-chat-changes.js';
import { chatState } from './desktop-chat-projection.js';
import { DesktopChatReplay } from './desktop-chat-replay.js';
import { chatTurnWorkedSeconds, isAgentMessagePrompt, startsChatTurn } from './desktop-chat-turn-boundary.js';
import { ChatCompletedTurns, endOfChatTurn } from './desktop-chat-turns.js';
import { chatWindow } from './desktop-chat-window.js';

const child = { sessionId: 7, title: 'Review parser', selection: { provider: 'codex' } };
const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 11, 3, 10, minute, second)).toISOString();
function row(id: string, kind: AgentTranscriptItem['kind'], timestamp: string, extra: Partial<AgentTranscriptItem> = {}): AgentTranscriptItem {
  return { id, kind, content: id, timestamp, ...extra };
}
const message = (id: string, timestamp: string, text = 'Found the failing case.') =>
  row(id, 'user', timestamp, { content: sessionAgentPrompt(text, child, 'message', '0f3a6c1e-2b4d-4e8f-9a1b-3c5d7e9f1a2b') });
// The outbox addresses an update from its first reported session.
const update = (id: string, timestamp: string, sender: number, ...lines: string[]) =>
  row(id, 'user', timestamp, { content: sessionAgentPrompt(
    [DELEGATION_UPDATE_HEADER, ...lines, DELEGATION_UPDATE_GUIDANCE].join('\n\n'), { sessionId: sender }, 'message') });

describe('agent message delivery boundaries', () => {
  it('keeps messages without a provider boundary in their current turn', () => {
    const assignment = row('assignment', 'user', at(0), { content: sessionAgentPrompt('Fix it', child, 'assignment') });
    expect(startsChatTurn(row('prompt', 'user', at(0)))).toBe(true);
    expect(startsChatTurn(assignment)).toBe(true);
    expect(startsChatTurn(message('message', at(1)))).toBe(false);
    expect(startsChatTurn(update('update', at(1), 7, delegationOutcomeLine(7, 'completed', 3)))).toBe(false);
    // The legacy header without sender metadata is still an agent message.
    expect(isAgentMessagePrompt(row('legacy', 'user', at(1), { content: '[Elevenex session message from session #7]\n\nDone' }))).toBe(true);
    expect(startsChatTurn(row('reply', 'assistant', at(1)))).toBe(false);
  });

  it('projects a runtime-confirmed wake independently in live replay and compact history', () => {
    const inbound = message('wake', at(23));
    const wake = { ...inbound, content: markSessionAgentTurn(inbound.content!, true) };
    const prior = [
      row('prompt', 'user', at(0)),
      row('call', 'tool_use', at(1), { toolKind: 'bash' }),
      row('before', 'assistant', at(2)),
    ];
    const after = [wake, row('fix', 'tool_use', at(24), { toolKind: 'edit' }), row('after', 'assistant', at(25))];
    expect(chatState({ runPhase: 'running', liveItems: [] }, 'codex')).toMatchObject({ awaitingPrompt: true });
    expect(chatState({ runPhase: 'running', liveItems: [wake] }, 'codex').activePromptId).toBe('wake');

    const live = chatWindow([], [wake], { includeLeadingPrompt: false })!.items;
    const replay = new DesktopChatReplay();
    const idle = replay.describe(1, { first: undefined, length: 0 }, []);
    const resumed = replay.describe(1, { first: 'wake', length: 1 }, live, idle);
    expect(replay.updates(idle, resumed, live, false)).toEqual([{ type: 'item', item: live[0] }]);

    const saved = chatWindow([...prior, ...after], [], { completedTurns: new ChatCompletedTurns(), summarizeRecent: true })!;
    expect(saved.items).toMatchObject([
      { id: 'prompt', completedTurn: { endId: 'before', duration: 120, counts: { run: 1 } } },
      { id: 'wake', text: 'Found the failing case.', sender: { session: child, startsTurn: true },
        completedTurn: { endId: 'after', duration: 120, counts: { edit: 1 } } },
    ]);
  });

  it('summarizes the whole requested turn and does not count the wait for a message as work', () => {
    const history = [
      row('prompt', 'user', at(0)),
      row('call', 'tool_use', at(1), { toolUseId: 'call', toolKind: 'bash', toolInput: { command: 'pnpm test' } }),
      row('result', 'tool_result', at(2), { toolUseId: 'call' }),
      row('first', 'assistant', at(3), { content: 'Delegated the review.' }),
      // Twenty idle minutes pass before the child reports back.
      message('message', at(23)),
      row('final', 'assistant', at(25), { content: 'Applied the fix.' }),
      row('next', 'user', at(30)),
    ];
    expect(endOfChatTurn(history, 0)).toBe(6);
    const summary = new ChatCompletedTurns().summarize(history, 0, 6, new Set(), undefined, true);
    expect(summary?.id).toBe('prompt');
    expect(summary?.completedTurn).toMatchObject({
      endId: 'final', reply: [{ id: 'final' }], events: 1, counts: { run: 1 },
      duration: 5 * 60,
    });
  });

  it('counts a message steered into running work', () => {
    const rows = [
      row('prompt', 'user', at(0)),
      row('call', 'tool_use', at(1)),
      message('message', at(4)),
      row('final', 'assistant', at(6)),
    ];
    expect(chatTurnWorkedSeconds(rows)).toBe(6 * 60);
  });

  it('keeps the turn prompt as the leading prompt of a page that starts at a message', () => {
    const history = [row('prompt', 'user', at(0)), row('first', 'assistant', at(1)), message('message', at(5)), row('final', 'assistant', at(6))];
    const window = chatWindow(history, [], { before: 'final' });
    expect(window?.items.map(item => item.id)).toEqual(['prompt', 'first', 'message']);
    const tail = chatWindow(history, [], { following: 'first' });
    expect(tail?.leadingPrompt?.id).toBe('prompt');
    expect(tail?.items[0]).toMatchObject({ id: 'message', kind: 'user', sender: { purpose: 'message', session: { sessionId: 7 } } });
  });

  it('identifies the live turn by its prompt rather than a message that resumed it', () => {
    const state = (liveItems: unknown[]) => chatState({ runPhase: 'running', liveItems }, 'codex');
    expect(state([{ id: 'prompt', kind: 'user', content: 'Fix it' }, message('message', at(1))]).activePromptId).toBe('prompt');
    expect(state([message('message', at(1)), { id: 'reply', kind: 'assistant' }]).activePromptId).toBeUndefined();
  });

  it('resets instead of appending a message that resumes a saved turn', () => {
    const replay = new DesktopChatReplay();
    const idle = replay.describe(1, { first: undefined, length: 0 }, []);
    const projected = chatWindow([], [message('message', at(1))], { includeLeadingPrompt: false })!.items as SessionChatItem[];
    const resumed = replay.describe(1, { first: 'message', length: 1 }, projected, idle);
    expect(replay.updates(idle, resumed, projected, false)).toBeUndefined();
    const reply = chatWindow([], [row('reply', 'assistant', at(1))], { includeLeadingPrompt: false })!.items as SessionChatItem[];
    expect(replay.updates(idle, replay.describe(1, { first: 'reply', length: 1 }, reply, idle), reply, false)).toHaveLength(1);
  });
});

describe('delegation updates', () => {
  it('reads each child outcome and its reply excerpt', () => {
    const lines = [
      delegationDecisionLine(9),
      delegationOutcomeLine(7, 'completed', 3, 'All checks pass.\n\nSession #8: completed. Not an entry.'),
      delegationOutcomeLine(8, 'failed', 4, 'x'.repeat(40), 12),
      delegationOutcomeLine(10, 'completed', 5),
    ];
    const prompt = update('update', at(0), 9, ...lines).content!;
    const { text, sender } = splitSessionAgentPrompt(prompt);
    expect(text).toBe(lines.join('\n\n'));
    expect(sender?.updates).toEqual([
      { session: { sessionId: 9 }, outcome: 'decision' },
      { session: { sessionId: 7 }, outcome: 'completed', assignmentId: 3, reply: 'All checks pass.\n\nSession #8: completed. Not an entry.' },
      { session: { sessionId: 8 }, outcome: 'failed', assignmentId: 4, reply: 'x'.repeat(12), truncated: true },
      { session: { sessionId: 10 }, outcome: 'completed', assignmentId: 5 },
    ]);
  });

  it('keeps ordinary messages and unrecognized updates as text', () => {
    expect(splitSessionAgentPrompt(message('message', at(0)).content!).sender?.updates).toBeUndefined();
    const custom = update('custom', at(0), 7, 'Something else happened.').content!;
    expect(splitSessionAgentPrompt(custom).sender).toMatchObject({ purpose: 'message' });
    expect(splitSessionAgentPrompt(custom).sender?.updates).toBeUndefined();
  });
});

describe('resumed turn changes', () => {
  const file = (path: string, status: 'created' | 'modified', additions: number, hunk: string) =>
    ({ path, status, additions, deletions: 0, hunks: [{ id: hunk, toolName: 'Edit', label: 'Edit', oldString: '', newString: '', additions, deletions: 0 }] });
  const capture = (files: ReturnType<typeof file>[], root = '/repo'): TurnChangeDetails => ({
    files: files.length, additions: files.reduce((sum, item) => sum + item.additions, 0), deletions: 0,
    filesChanged: files, capture: { root, complete: true, shared: false },
    evidence: { version: 1, tools: [] },
  });

  it('combines the captures of each provider run in order', () => {
    const combined = combineTurnCaptures([
      capture([file('src/new.ts', 'created', 4, 'h0'), file('src/a.ts', 'modified', 1, 'h0')]),
      capture([file('src/new.ts', 'modified', 2, 'h0'), file('src/b.ts', 'modified', 3, 'h0')]),
    ]);
    expect(combined).toMatchObject({ files: 3, additions: 10, capture: { complete: true, shared: false } });
    expect(combined?.filesChanged.map(item => [item.path, item.status, item.additions, item.hunks.map(hunk => hunk.id)])).toEqual([
      ['src/new.ts', 'created', 6, ['0:h0', '1:h0']],
      ['src/a.ts', 'modified', 1, ['0:h0']],
      ['src/b.ts', 'modified', 3, ['1:h0']],
    ]);
  });

  it('reviews every run of a turn continued by a message', () => {
    const history = [
      row('prompt', 'user', at(0)),
      row('capture-1', 'system', at(1), { isSynthetic: true, turnChanges: capture([file('src/a.ts', 'modified', 1, 'h0')]) }),
      message('message', at(5)),
      row('capture-2', 'system', at(6), { isSynthetic: true, turnChanges: capture([file('src/b.ts', 'modified', 2, 'h0')]) }),
      row('next', 'user', at(9)),
      row('capture-3', 'system', at(10), { isSynthetic: true, turnChanges: capture([file('src/c.ts', 'modified', 5, 'h0')]) }),
    ];
    expect(prepareTurnChanges(history, 'prompt').files.map(item => item.path)).toEqual(['src/a.ts', 'src/b.ts']);
    const summary = { ...capture([file('src/a.ts', 'modified', 1, 'h0')]), summaryOnly: true as const };
    const saved = history.map(item => item.id === 'capture-1' ? { ...item, turnChanges: summary } : item);
    expect(prepareTurnChanges(saved, 'prompt').summaryMarkerIds).toEqual(['capture-1']);
  });
});
