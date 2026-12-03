import { TranscriptNoticeTail, transcriptNotice } from '../agent-runtime/transcript-notice.js';
import { chatAgentEntry } from '../desktop-workspace/desktop-chat-agent-tools.js';
import type { ClaudeTranscriptItem } from './claude-runtime.types.js';
import { claudeNoticeAlias, claudeSystemDisplay, claudeUserDisplay, linkClaudeTaskNotices } from './claude-transcript-notices.js';

const timestamp = (offset: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, offset)).toISOString();
const item = (id: string, offset: number, fields: Partial<ClaudeTranscriptItem> = {}): ClaudeTranscriptItem =>
  ({ id, kind: 'system', timestamp: timestamp(offset), ...fields });

describe('Claude transcript notices', () => {
  it('projects the structured Agent handback and resolved model, retaining its raw tool evidence', () => {
    const report = 'Receipt marker: ORCHID\n\nTotal: 67 (41 + 26)';
    const mirror = '[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n  ' +
      report.replace(/\n/g, '\n  ') + '\nagentId: worker\n<usage>subagent_tokens: 864\ntool_uses: 0</usage>';
    const original = item('launch', 1, { kind: 'tool_use', toolKind: 'task_agent', toolName: 'Agent', toolUseId: 'call',
      toolInput: { description: 'Check receipt arithmetic', model: 'sonnet' } });
    const [launch, receipt] = linkClaudeTaskNotices([original, item('receipt', 2, {
      kind: 'tool_result', toolUseId: 'call', content: mirror, providerToolResult: {
        status: 'completed', agentId: 'worker', resolvedModel: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: report }],
      },
    })]);
    for (const call of [launch, original]) expect(chatAgentEntry(call, receipt)).toMatchObject({
      operation: { type: 'native', identity: { provider: 'claude', model: 'claude-sonnet-5-5' } },
      result: { agentId: 'worker', status: 'completed', detail: 'Receipt marker: ORCHID Total: 67 (41 + 26)' },
    });
    expect(receipt.content).toBe(mirror);
    const fallback = linkClaudeTaskNotices([original, { ...receipt, nativeTask: undefined, providerToolResult: undefined }])[1];
    expect(fallback.nativeTask?.detail).toBe(report);
  });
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
  it('links a named peer handback to its native child and keeps the report Markdown', () => {
    const handback = '<agent-message from="reviewer">\n[Subagent hand-back] Final report. The report follows:\n' +
      '  **Ready**.\n  \n  - First check passed.\n</agent-message>';
    const rows = linkClaudeTaskNotices([
      item('start', 1, { kind: 'tool_use', toolKind: 'task_agent', toolName: 'Agent', toolUseId: 'call', toolInput: { name: 'reviewer' } }),
      item('launch', 2, { kind: 'tool_result', toolUseId: 'call', providerToolResult: { agentId: 'child' } }),
      item('return', 3, claudeUserDisplay(handback, {}) ?? {}),
    ]);
    expect(rows[2].content).toBe('Received a final response from reviewer\n\n**Ready**.\n\n- First check passed.');
    expect(rows[2].notice?.inbound).toEqual({ name: 'reviewer', delivery: 'completed' });
    expect(chatAgentEntry(rows[2])?.result?.agents).toMatchObject([{ agentId: 'child', status: 'completed' }]);
    expect(claudeUserDisplay(handback, { origin: { kind: 'human' } })).toEqual({ kind: 'user', content: handback });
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
      notice: { kind: 'agent', inbound: { delivery: 'completed' } },
    });
    // A background command's lifecycle is not a message from an agent.
    expect(claudeSystemDisplay({ subtype: 'task_notification', task_id: 'shell', status: 'completed', summary: 'Built' })?.notice?.inbound)
      .toBeUndefined();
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

  it('enriches the first receipt with the returned text and the actual child identity', () => {
    const summary = claudeSystemDisplay({ subtype: 'task_notification', task_id: 'task', status: 'completed',
      tool_use_id: 'launch', summary: 'Finished review' });
    const echo = claudeUserDisplay('<task-notification><task-id>task</task-id><tool-use-id>launch</tool-use-id>' +
      '<status>completed</status><summary>Finished review</summary><result>One issue:\n\nCheck the queue.</result></task-notification>',
      { isSynthetic: true });
    const rows = linkClaudeTaskNotices([
      item('start', 1, { kind: 'tool_use', toolKind: 'task_agent', toolUseId: 'launch' }),
      item('dispatch', 2, { kind: 'tool_result', toolUseId: 'launch', providerToolResult: { agentId: 'child' } }),
      item('update', 3, summary), item('echo', 4, echo ?? {}),
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ id: 'update', nativeTask: { agentId: 'child', status: 'completed' },
      content: 'Agent finished\n\nFinished review\n\nOne issue:\n\nCheck the queue.' });
  });

  it('attaches named Claude messages and stops to the owned worker and leaves shell stops alone', () => {
    const [launch, receipt, message, stop, shell] = linkClaudeTaskNotices([
      item('start', 1, { kind: 'tool_use', toolKind: 'task_agent', toolName: 'Agent', toolUseId: 'launch',
        toolInput: { name: 'reviewer', description: 'Check queue', model: 'sonnet' } }),
      item('receipt', 2, { kind: 'tool_result', toolUseId: 'launch', providerToolResult: { agentId: 'worker', isAsync: true } }),
      item('message', 3, { kind: 'tool_use', toolName: 'SendMessage', toolInput: { to: 'reviewer', message: 'Also check retries' } }),
      item('stop', 4, { kind: 'tool_use', toolName: 'TaskStop', toolInput: { task_id: 'worker' } }),
      item('shell-stop', 5, { kind: 'tool_use', toolName: 'TaskStop', toolInput: { task_id: 'shell' } }),
    ]);
    expect(chatAgentEntry(launch, receipt)?.operation.identity).toMatchObject({ provider: 'claude', model: 'sonnet' });
    expect(chatAgentEntry(message)?.operation).toMatchObject({ type: 'message', agents: ['worker'], message: 'Also check retries' });
    expect(chatAgentEntry(stop)?.operation).toEqual({ type: 'stop', agents: ['worker'] });
    expect(chatAgentEntry(shell)).toBeUndefined();
  });
});
