import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';
import { DELEGATION_UPDATE_GUIDANCE, DELEGATION_UPDATE_HEADER, sessionAgentPrompt, splitSessionAgentPrompt } from '../sessions/session-agent-message.js';
import { chatAgentEntry } from './desktop-chat-agent-tools.js';
import { chatItem, chatState } from './desktop-chat-projection.js';
import { ChatCompletedTurns } from './desktop-chat-turns.js';
import { AntigravityTurn } from '../antigravity-runtime/antigravity-acp.js';
import { visibleAntigravityItems } from '../antigravity-runtime/antigravity-history.js';

const at = '2026-11-24T02:00:00.000Z';
const row = (id: string, kind: AgentTranscriptItem['kind'], extra: Partial<AgentTranscriptItem> = {}): AgentTranscriptItem =>
  ({ id, kind, timestamp: at, ...extra });

describe('projecting delegation into chat', () => {
  it('displays the outbox result without model instructions and preserves ordinary agent messages', () => {
    const body = 'Session #7: completed. Assignment #1.\nChild reply excerpt:\nResult\n\n' + DELEGATION_UPDATE_GUIDANCE;
    const update = [DELEGATION_UPDATE_HEADER, body, DELEGATION_UPDATE_GUIDANCE].join('\n\n');
    const child = { sessionId: 7 };
    const projected = (text: string) => chatItem(row('notice', 'user', { content: text }));
    expect(projected(sessionAgentPrompt(update, child, 'message'))).toMatchObject({ text: body, sender: { session: child } });
    expect(projected(sessionAgentPrompt(update, child, 'message', '00000000-0000-4000-8000-000000000001')).text).toBe(update);
    expect(projected(update).text).toBe(update);
  });
  it('projects Antigravity ACP invocations into session and native cards through its real turn adapter', () => {
    const turn = new AntigravityTurn('turn');
    turn.update({ sessionUpdate: 'tool_call', title: 'Run mcp_elevenex_create_session?', kind: 'other',
      toolCallId: 'launch', rawInput: { name: 'Check queue' }, _meta: { is_mcp_tool_call: true } });
    turn.update({ sessionUpdate: 'tool_call_update', toolCallId: 'launch', status: 'completed',
      rawOutput: { structuredContent: { data: { sessionId: 7, provider: 'pi' } } } });
    turn.update({ sessionUpdate: 'tool_call', title: 'Running invoke_subagent', kind: 'other',
      toolCallId: 'native', rawInput: { Role: 'Reviewer', Prompt: 'Check layout' } });
    turn.update({ sessionUpdate: 'tool_call', title: 'Run mcp_other_create_session', toolCallId: 'other',
      _meta: { is_mcp_tool_call: true } });
    const [launch, receipt, native, other] = visibleAntigravityItems(4, turn.items);
    expect(chatAgentEntry(launch, receipt)).toMatchObject({ operation: { type: 'launch', title: 'Check queue' }, result: { session: { sessionId: 7 } } });
    expect(chatAgentEntry(native)).toMatchObject({ operation: { type: 'native', title: 'Reviewer', identity: { provider: 'antigravity' } },
      result: { agentId: expect.stringMatching(/^agy-4-/), status: 'running' } });
    expect(chatAgentEntry(other)).toBeUndefined();
  });
  it('projects a parent-directed message through the existing agent message operation', () => {
    const call = row('message', 'tool_use', { toolKind: 'mcp', providerToolName: 'mcp__elevenex__send_session_message',
      toolInput: { to: 'parent', message: 'Need a decision', requestId: 'question' } });
    const receipt = row('receipt', 'tool_result', { providerToolResult: { data: {
      sessionId: 7, messageId: '11111111-1111-4111-8111-111111111111', disposition: 'queued', status: 'running',
    } } });
    expect(chatAgentEntry(call, receipt)).toMatchObject({
      operation: { type: 'message', message: 'Need a decision', requestId: 'question' },
      result: { session: { sessionId: 7 }, delivery: 'queued', messageId: '11111111-1111-4111-8111-111111111111' },
    });
  });
  it.each([
    ['Claude Code', 'mcp__elevenex__create_session', { name: 'Review' }, [{ type: 'text', text: '{"data":{"sessionId":8,"provider":"claude"}}' }]],
    ['Codex', 'create_session', { server: 'elevenex', arguments: { name: 'Review' } }, { structured_content: { data: { sessionId: 8, provider: 'codex' } } }],
    ['Pi', 'mcp__elevenex__create_session', { name: 'Review' }, { details: { data: { sessionId: 8, provider: 'pi' } } }],
    ['OpenCode', 'elevenex_create_session', { name: 'Review' }, '{"data":{"sessionId":8,"provider":"opencode"}}'],
  ])('projects the %s invocation and receipt', (_label, providerToolName, toolInput, providerToolResult) => {
    const call = row('call', 'tool_use', { providerToolName, toolInput, toolKind: 'mcp' });
    const receipt = row('receipt', 'tool_result', { providerToolResult });
    expect(chatAgentEntry(call, receipt)).toMatchObject({
      operation: { type: 'launch', title: 'Review' },
      result: { session: { sessionId: 8, selection: { provider: expect.any(String) } } },
    });
  });
  it('projects authenticated sender metadata from saved, dispatching and legacy prompts', () => {
    const parent = { sessionId: 7, taskId: 4, title: 'Review <retry>', selection: { provider: 'claude' } };
    const prompt = sessionAgentPrompt('Review the queue.', parent, 'assignment');
    expect(chatItem(row('prompt', 'user', { content: prompt }))).toMatchObject({
      text: 'Review the queue.', sender: { session: parent, purpose: 'assignment' },
    });
    expect(chatState({ pendingPrompts: [{ id: 'p', prompt }] }, 'codex', []).queue).toMatchObject([
      { id: 'p', text: 'Review the queue.', sender: { session: parent } },
    ]);
    expect(splitSessionAgentPrompt('[Elevenex session message from session #7]\n\nFollow up')).toEqual({
      text: 'Follow up', sender: { session: { sessionId: 7 }, purpose: 'message' },
    });
  });

  it('keeps replies at the receipt position and preserves the launch in a compact saved turn', () => {
    const start = row('start', 'tool_use', { toolKind: 'mcp', toolUseId: 'c1',
      toolInput: { server: 'elevenex', tool: 'create_session', arguments: { name: 'Review', provider: 'codex', requestId: 'review' } } });
    const created = row('created', 'tool_result', { toolUseId: 'c1',
      providerToolResult: { structuredContent: { data: { sessionId: 8, name: 'Review', taskId: 4, provider: 'codex', promptStatus: 'running' } } } });
    const wait = row('wait', 'tool_use', { toolKind: 'mcp', toolUseId: 'c2',
      providerToolName: 'mcp__elevenex__await_session_event', toolInput: { sessionIds: [8, 8, -1] } });
    const answer = row('received', 'tool_result', { toolUseId: 'c2',
      content: JSON.stringify([{ type: 'text', text: JSON.stringify({ data: {
        sessionId: 8, taskId: 4, assignmentId: 3, status: 'completed', reply: { id: 'child-final', text: '**Ready.**', truncated: false },
      } }) }]),
    });
    const prompt = row('prompt', 'user', { content: 'Review it' });
    const final = row('reply', 'assistant', { content: 'All set.', assistantPhase: 'final' });
    const turn = [prompt, start, created, wait, answer, final];
    const projector = new ChatCompletedTurns();
    const summary = projector.summarize(turn, 0, turn.length, new Set(), undefined, true);
    expect(summary?.completedTurn?.agents).toMatchObject([
      { id: 'start', operation: { type: 'launch', requestId: 'review' }, result: { session: { sessionId: 8, title: 'Review' }, status: 'running' } },
      { id: 'wait', operation: { type: 'wait', sessions: [8] }, result: { assignmentId: 3, status: 'completed', detail: '**Ready.**' } },
    ]);
    expect(summary?.completedTurn?.agents?.[1]?.result?.reply).toBeUndefined();
    const work = projector.timeline(turn, summary!.completedTurn!.revision, 0, true);
    expect(work?.timeline[3]).toMatchObject({
      id: 'received', kind: 'result', agent: { id: 'wait', result: { assignmentId: 3, reply: { id: 'child-final', text: '**Ready.**' } } },
    });
    expect(chatAgentEntry({ ...start, toolInput: { server: 'other', tool: 'create_session' } }, created)).toBeUndefined();
  });

  it.each([
    { status: 'completed', message: 'Checked the tracker.' },
    { status: { completed: { message: 'Checked the tracker.' } } },
    { completed: 'Checked the tracker.' },
  ])('uses a native harness wait receipt to record a finished agent outcome (%j)', state => {
    const wait = row('wait', 'tool_use', { toolKind: 'agent_collaboration', toolName: 'multi_agent.wait_agent',
      toolInput: { receiverThreadIds: ['worker'] } });
    const answer = row('receipt', 'tool_result', {
      content: JSON.stringify({ agentsStates: { worker: state } }),
    });
    expect(chatAgentEntry(wait, answer)).toMatchObject({
      operation: { type: 'native-wait', agents: ['worker'] },
      result: { agents: [{ agentId: 'worker', status: 'completed', detail: 'Checked the tracker.' }] },
    });
  });

  it('projects a blocking delegation result on its launch receipt', () => {
    const call = row('launch', 'tool_use', {
      toolKind: 'mcp', providerToolName: 'mcp__elevenex__create_session',
      toolInput: { name: 'Review', mode: 'wait', provider: 'codex' },
    });
    const answer = row('result', 'tool_result', {
      providerToolResult: { data: {
        sessionId: 8, provider: 'codex', accepted: true, promptStatus: 'running',
        result: { event: 'completed', status: 'completed', reply: { id: 'final', text: 'Reviewed.' } },
      } },
    });
    expect(chatAgentEntry(call, answer)?.result).toMatchObject({
      status: 'completed', detail: 'Reviewed.',
    });
    expect(chatAgentEntry(call, answer)?.result?.reply).toBeUndefined();
    expect(chatAgentEntry(answer, call)).toMatchObject({
      operation: { type: 'launch', title: 'Review' },
      result: { session: { sessionId: 8 }, status: 'completed', event: 'completed', reply: { id: 'final', text: 'Reviewed.' } },
    });
  });

  describe('native agent lifecycle', () => {
    const collab = (id: string, tool: string, input: Record<string, unknown>) =>
      row(id, 'tool_use', { toolKind: 'agent_collaboration', toolName: tool, providerToolName: tool, providerToolInput: input });

    it('identifies a live Codex spawn from its receiver before a receipt arrives', () => {
      const call = collab('spawn', 'spawn_agent', { prompt: 'Map checkout', receiverThreadIds: ['thread-1'] });
      expect(chatAgentEntry(call)).toMatchObject({ operation: { type: 'native', title: 'Map checkout' }, result: { agentId: 'thread-1', status: 'running' } });
      const done = row('done', 'tool_result', { content: JSON.stringify({ agentsStates: { 'thread-1': { status: 'completed', message: 'Mapped.' } } }) });
      expect(chatAgentEntry(call, done)?.result).toMatchObject({ agentId: 'thread-1', status: 'completed', detail: 'Mapped.' });
    });

    it.each([
      ['live send input', 'send_input', { id: 'tool-call-id', receiverThreadIds: ['thread-1'], prompt: 'Also check retries' }, 'message'],
      ['persisted send input', 'send_input', { id: 'thread-1', message: 'Also check retries' }, 'message'],
      ['persisted item input', 'send_input', { id: 'thread-1', items: [{ type: 'text', text: 'Also check retries' }] }, 'message'],
      ['close agent', 'close_agent', { id: 'thread-1' }, 'stop'],
      ['live close agent', 'closeAgent', { receiverThreadIds: ['thread-1'] }, 'stop'],
    ])('projects a Codex %s as a native control', (_label, tool, input, type) => {
      const entry = chatAgentEntry(collab('control', tool, input), row('receipt', 'tool_result', { content: '{"submission_id":"s"}' }));
      expect(entry).toMatchObject({ operation: { type, agents: ['thread-1'] }, result: { agentId: 'thread-1' } });
      expect(entry?.operation.sessions).toBeUndefined();
      if (type === 'message') expect(entry).toMatchObject({ operation: { message: 'Also check retries' }, result: { delivery: 'accepted' } });
      else expect(entry?.result?.status).toBe('stopped');
    });

    it('does not invent a target for an unaddressed control and reports failed delivery', () => {
      expect(chatAgentEntry(collab('control', 'send_input', { message: 'hi' }))).toBeUndefined();
      const failed = chatAgentEntry(collab('control', 'send_input', { id: 'thread-1', message: 'hi' }),
        row('receipt', 'tool_result', { content: 'agent not found', isError: true }));
      expect(failed).toMatchObject({ failed: true, result: { status: 'error', detail: 'agent not found' } });
      expect(failed?.result?.delivery).toBeUndefined();
    });

    it('uses a native handback body as the agent outcome', () => {
      const handback = row('handback', 'system', {
        nativeTask: { agentId: 'task-1', provider: 'claude', status: 'completed', detail: 'Completed' },
        agentMessage: { sender: 'task-1', messageType: 'result', body: 'Found the race in ready().', bodyUnavailable: false },
      });
      expect(chatAgentEntry(handback)).toMatchObject({
        operation: { type: 'native-wait', agents: ['task-1'] },
        result: { agents: [{ agentId: 'task-1', status: 'completed', detail: 'Found the race in ready().' }] },
      });
      const stopped = row('stopped', 'system', { nativeTask: { agentId: 'task-1', provider: 'claude', status: 'stopped' } });
      expect(chatAgentEntry(stopped)?.result?.agents?.[0]?.status).toBe('stopped');
    });

    it('hands a system-row native result back to its agent by sender identity', () => {
      const message = { sender: 'Explorer', senderId: 'task-1', messageType: 'result' as const, body: 'Done mapping.', bodyUnavailable: false };
      expect(chatAgentEntry(row('back', 'system', { agentMessage: message }))).toMatchObject({
        id: 'back', operation: { type: 'native-wait', agents: ['task-1'] },
        result: { agents: [{ agentId: 'task-1', status: 'completed', detail: 'Done mapping.' }] },
      });
      expect(chatAgentEntry(row('back', 'user', { agentMessage: message }))).toBeUndefined();
      expect(chatAgentEntry(row('back', 'system', { agentMessage: { ...message, messageType: 'message' } }))).toBeUndefined();
      expect(chatAgentEntry(row('back', 'system', { agentMessage: { ...message, senderId: undefined } }))).toBeUndefined();
    });

    it('keeps an Antigravity launch running with its native identity after the dispatch receipt', () => {
      const call = row('launch', 'tool_use', { toolKind: 'task_agent', toolName: 'Agent', toolInput: { description: 'Map checkout' },
        nativeTask: { agentId: 'worker-1', provider: 'antigravity' } });
      const receipt = row('ack', 'tool_result', { content: 'Subagent dispatched.' });
      expect(chatAgentEntry(call, receipt)).toMatchObject({ result: { agentId: 'worker-1', status: 'running' } });
      expect(chatAgentEntry(call, receipt)?.result?.detail).toBeUndefined();
      expect(chatAgentEntry(call, { ...receipt, isError: true })).toMatchObject({ failed: true, result: { agentId: 'worker-1', status: 'error' } });
    });

    it('keeps every launch in a folded turn that exceeds the agent index bound', () => {
      const prompt = row('prompt', 'user', { content: 'Fan out' });
      const work = Array.from({ length: 40 }, (_, index) => [
        collab('wait-' + index, 'wait', { receiverThreadIds: ['a-' + index] }),
        collab('send-' + index, 'send_input', { id: 'a-' + index, message: 'More' }),
      ]).flat();
      const launches = Array.from({ length: 6 }, (_, index) => collab('spawn-' + index, 'spawn_agent', { prompt: 'Agent ' + index, receiverThreadIds: ['a-' + index] }));
      const final = row('reply', 'assistant', { content: 'Done.', assistantPhase: 'final' });
      const outcome = row('handback', 'system', { nativeTask: { agentId: 'a-2', provider: 'codex', status: 'completed', detail: 'Found the issue' } });
      const turn = [prompt, ...work, ...launches, outcome, ...work.map(item => ({ ...item, id: 'next-' + item.id })), final];
      const summary = new ChatCompletedTurns().summarize(turn, 0, turn.length, new Set(), undefined, true);
      const agents = summary?.completedTurn?.agents ?? [];
      expect(agents).toHaveLength(16);
      expect(agents.filter(entry => entry.operation.type === 'native').map(entry => entry.result?.agentId))
        .toEqual(['a-0', 'a-1', 'a-2', 'a-3', 'a-4', 'a-5']);
      expect(agents.find(entry => entry.result?.agentId === 'a-2')?.result).toMatchObject({ status: 'completed', detail: 'Found the issue' });
    });
  });
});
