import { TranscriptNoticeTail, transcriptNotice } from '../agent-runtime/transcript-notice.js';
import type { ClaudeTranscriptItem } from './claude-runtime.types.js';
import { claudeNoticeAlias, claudeSystemDisplay, claudeUserDisplay, linkClaudeTaskNotices } from './claude-transcript-notices.js';

const timestamp = (offset: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, offset)).toISOString();
const item = (id: string, offset: number, fields: Partial<ClaudeTranscriptItem> = {}): ClaudeTranscriptItem =>
  ({ id, kind: 'system', timestamp: timestamp(offset), ...fields });

describe('Claude transcript notices', () => {
  it('distinguishes actual human text from provider interruption and skill messages', () => {
    const stop = '[Request interrupted by user for tool use]';
    const skill = 'Base directory for this skill: C:\\skills\\checks\n\nPrivate instructions';
    expect(claudeUserDisplay(stop, { origin: { kind: 'human' } })).toEqual({ kind: 'user', content: stop });
    expect(claudeUserDisplay(stop, {})).toMatchObject({ kind: 'system', notice: { kind: 'interruption', tone: 'info' } });
    expect(claudeUserDisplay(skill, { isSynthetic: true })).toMatchObject({
      kind: 'system', content: 'Loaded skill checks', notice: { kind: 'skill' },
    });
    expect(claudeUserDisplay('Internal environment details', { isSynthetic: true })).toBeNull();
    expect(claudeUserDisplay('Compressed context', { isCompactSummary: true })).toBeNull();
    expect(claudeUserDisplay('Can you check this?\n' + stop, {})).toMatchObject({ kind: 'user' });
  });

  it('deduplicates task event and transcript echo and uses the verified child tool', () => {
    const echo = claudeUserDisplay(
      '<task-notification>\n<task-id>worker</task-id>\n<status>completed</status>\n' +
      '<output-file>/private/task.output</output-file>\n<summary>Tests passed</summary>\n</task-notification>',
      { isSynthetic: true },
    );
    const rows = linkClaudeTaskNotices([
      item('start', 1, { kind: 'tool_use', toolKind: 'task_agent', toolUseId: 'call' }),
      item('launch', 2, { kind: 'tool_result', toolUseId: 'call', providerToolResult: { agentId: 'worker' } }),
      item('echo', 3, echo ?? {}),
      item('edge', 4, claudeSystemDisplay({ subtype: 'task_notification', task_id: 'worker', status: 'completed',
        tool_use_id: 'call', summary: 'Tests passed' }) ?? {}),
    ]);
    expect(rows.map(row => row.id)).toEqual(['start', 'launch', 'echo']);
    expect(rows[2]).toMatchObject({
      content: 'Agent finished\n\nTests passed',
      nativeTask: { agentId: 'worker', status: 'completed', detail: 'Tests passed' },
    });
  });

  it('retains the live-only notice at its chronological position and adopts the later saved receipt', () => {
    const tail = new TranscriptNoticeTail(claudeNoticeAlias);
    const input = item('prompt', 0, { kind: 'user' });
    const actor = item('result', 1, { kind: 'assistant' });
    const stop = item('live-stop', 2, transcriptNotice('interruption', 'Stopped by user'));
    const next = item('another', 3, { kind: 'user' });
    tail.remember(stop);
    expect(tail.merge([input, actor, next], [stop])).toEqual([input, actor, next]);
    expect(tail.merge([input, actor, next], [])).toEqual([input, actor, stop, next]);
    const saved = [input, actor, { ...stop, id: 'saved-stop' }, next];
    expect(tail.merge(saved, [])).toBe(saved);
  });
});
