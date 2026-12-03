import { describe, expect, it } from 'vitest';
import type { SessionChatItem, SessionChatNotice, SessionChatState } from '@elevenex/shared';
import { chatExchanges } from './session-chat-transcript';
import { hasNotice, noticeStep, noticeView } from './session-chat-notice';

const state: SessionChatState = {
  provider: 'claude', phase: 'idle', canInterrupt: false, error: null,
  model: null, models: [], reasoning: null, plan: false, permissionMode: null,
  permissionModes: [], context: null, queue: [], queuePaused: false,
  permission: null, question: null, activity: [],
};
const item = (id: string, kind: SessionChatItem['kind'], text = '', extra: Partial<SessionChatItem> = {}): SessionChatItem => ({
  id, kind, text, timestamp: '2026-11-18T12:00:00Z', toolId: null,
  toolName: null, toolKind: null, input: '', error: false, truncated: false, ...extra,
});
const notice = (id: string, notice: SessionChatNotice, detail = '', kind: 'system' | 'error' = 'system') =>
  item(id, kind, detail ? `${notice.title}\n\n${detail}` : notice.title, { notice });
const fresh = new Set<string>();

describe('runtime notices', () => {
  it('splits the saved text into a title and detail', () => {
    const row = notice('n', { kind: 'skill', title: 'Loaded skill frontend-design', tone: 'info' }, 'From .claude/skills');
    expect(hasNotice(row)).toBe(true);
    if (!hasNotice(row)) return;
    expect(noticeView(row)).toMatchObject({ icon: 'file', title: 'Loaded skill frontend-design', detail: 'From .claude/skills' });
    expect(noticeStep(row, 'n')).toMatchObject({ kind: 'tool', verb: 'Loaded skill frontend-design', status: 'done', output: 'From .claude/skills' });
  });

  it('keeps older untyped system and error rows as prose', () => {
    const [turn] = chatExchanges([item('u', 'user', 'go'), item('s', 'system', 'Turn completed')], state, fresh);
    expect(turn!.steps.map(step => step.kind)).toEqual(['note']);
  });

  it('marks only danger notices as failed', () => {
    const [turn] = chatExchanges([
      item('u', 'user', 'go'),
      notice('a', { kind: 'compaction', title: 'Context compacted', tone: 'success' }),
      notice('b', { kind: 'retry', title: 'Retrying request', tone: 'warning' }),
      notice('c', { kind: 'hook', title: 'Hook failed', tone: 'danger' }, 'exit 2', 'error'),
    ], state, fresh);
    expect(turn!.steps.map(step => [step.verb, step.status, step.meta])).toEqual([
      ['Context compacted', 'done', undefined],
      ['Retrying request', 'done', 'Warning'],
      ['Hook failed', 'failed', undefined],
    ]);
  });

  it('shows a user stop without a reply as stopped, never failed', () => {
    const stop = notice('stop', { kind: 'interruption', title: 'You stopped this turn', tone: 'warning' });
    const [turn] = chatExchanges([item('u', 'user', 'go'), stop], { ...state, phase: 'error', error: 'aborted' }, fresh);
    expect(turn).toMatchObject({ status: 'stopped', error: 'You stopped this turn' });
  });

  it('reports provider errors and keeps partial replies visible on stopped turns', () => {
    const failure = notice('stop', { kind: 'interruption', title: 'Provider stopped', tone: 'danger' });
    const [failed] = chatExchanges([item('u', 'user', 'go'), failure], { ...state, phase: 'error', error: 'boom' }, fresh);
    expect(failed!.status).toBe('failed');
    const replied = notice('stop', { kind: 'interruption', title: 'You stopped this turn', tone: 'warning' });
    const [stopped] = chatExchanges([item('u', 'user', 'go'), item('a', 'assistant', 'Partial answer'), replied], state, fresh);
    expect(stopped).toMatchObject({ status: 'stopped', answer: 'Partial answer' });
    const [completed] = chatExchanges([item('u', 'user', 'go'), replied, item('a', 'assistant', 'Later reply')], state, fresh);
    expect(completed!.status).toBe('done');
  });

  it('retains the native agent outcome when its record also has a notice', () => {
    const agent: SessionChatItem['agent'] = { id: 'a', at: '2026-11-18T12:00:00Z',
      operation: { type: 'native-wait', agents: ['agent'] },
      result: { agents: [{ agentId: 'agent', status: 'completed' }] } };
    const row = { ...notice('a', { kind: 'agent', title: 'Agent finished', tone: 'success' }), agent };
    const [turn] = chatExchanges([item('u', 'user', 'go'), row], state, fresh);
    expect(turn!.steps[0]!.agentEntry).toBe(agent);
  });

  it('uses the saved interrupted flag before activity loads', () => {
    const prompt = item('u', 'user', 'go', { completedTurn: {
      revision: 'a'.repeat(64), endId: 'e', reply: [], beforeReply: 0, total: 2, counts: {}, failures: 0, interrupted: true,
    } });
    const [turn] = chatExchanges([prompt], state, fresh);
    expect(turn).toMatchObject({ status: 'stopped' });
  });
});
