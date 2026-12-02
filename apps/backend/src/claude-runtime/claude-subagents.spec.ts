import {
  mergeClaudeTask,
  mergeClaudeSubagent,
  retainClaudeTasks,
  savedClaudeSubagents,
  taskSubagent,
} from './claude-subagents.js';
import type { ClaudeTaskState } from './claude-runtime.types.js';

const task = (
  status: ClaudeTaskState['status'] = 'running',
): ClaudeTaskState => ({
  taskId: 'worker',
  runId: '001',
  status,
  updatedAt: '2026-10-12T10:00:00Z',
});
describe('Claude native task state', () => {
  it('keeps a completed worker’s resolved model and report after a cold read', () => {
    const timestamp = '2026-12-01T23:30:27Z';
    const [child] = savedClaudeSubagents(['worker'], [
      { kind: 'tool_use', toolKind: 'task_agent', id: 'tool', toolUseId: 'c', timestamp, toolInput: { model: 'sonnet' } },
      { kind: 'tool_result', id: 'receipt', toolUseId: 'c', timestamp, content: '[Subagent hand-back] Harness frame',
        providerToolResult: { status: 'completed', agentId: 'worker', resolvedModel: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'The other agent is still running.' }] } },
      { kind: 'system', id: 'notice', timestamp, nativeTask: { agentId: 'worker', provider: 'claude', status: 'completed', detail: 'Finished' } },
    ]);
    expect(child).toMatchObject({ model: 'claude-sonnet-5-5', executionStatus: 'completed', lastAssistantMessage: 'The other agent is still running.' });
  });
  it('restores structured launch receipts and the later handback only for verified children', () => {
    const timestamp = '2026-11-01T10:00:00Z';
    const agents = savedClaudeSubagents(['worker', 'unknown'], [
      { kind: 'tool_use', toolKind: 'task_agent', id: 'tool', toolUseId: 'launch', timestamp, toolInput: { description: 'Review errors', model: 'sonnet' } },
      { kind: 'tool_result', id: 'dispatch', toolUseId: 'launch', timestamp, providerToolResult: { agentId: 'worker', isAsync: true } },
      { kind: 'system', id: 'handback', timestamp, nativeTask: { agentId: 'worker', provider: 'claude', status: 'error', detail: 'Could not read log' } },
      { kind: 'system', id: 'other', timestamp, nativeTask: { agentId: 'foreign', provider: 'claude', status: 'completed' } },
    ]);
    expect(agents).toMatchObject([
      { agentId: 'worker', executionStatus: 'error', parentToolUseId: 'launch', displayName: 'Review errors', model: 'sonnet', lastAssistantMessage: 'Could not read log' },
      { agentId: 'unknown', executionStatus: 'unavailable' },
    ]);
  });
  it('does not revive a completed run from metadata or late progress', () => {
    const done = task('completed');
    expect(
      mergeClaudeTask(done, {
        taskId: 'worker',
        description: 'Renamed',
        updatedAt: 'later',
      }).status,
    ).toBe('completed');
    expect(
      mergeClaudeTask(done, {
        taskId: 'worker',
        status: 'running',
        updatedAt: 'later',
      }).status,
    ).toBe('completed');
  });
  it('opens a newer run but ignores late events from an earlier run', () => {
    const resumed = mergeClaudeTask(
      task('completed'),
      { taskId: 'worker', runId: '002', status: 'running', updatedAt: 'new' },
      true,
    );
    expect(resumed).toMatchObject({
      status: 'running',
      runId: '002',
      startedAt: 'new',
    });
    expect(
      mergeClaudeTask(resumed, {
        taskId: 'worker',
        runId: '001',
        status: 'completed',
        updatedAt: 'later',
      }),
    ).toBe(resumed);
  });
  it('retains every live worker independently of settled history', () => {
    const tasks = [
      ...Array.from({ length: 250 }, (_, i) => ({
        ...task('completed'),
        taskId: `done-${i}`,
      })),
      ...Array.from({ length: 100 }, (_, i) => ({
        ...task(),
        taskId: `live-${i}`,
      })),
    ];
    const retained = retainClaudeTasks(
      tasks,
      (item) => item.status === 'running',
    );
    expect(retained).toHaveLength(300);
    expect(retained.filter((item) => item.status === 'running')).toHaveLength(
      100,
    );
  });
  it('enriches tasks from native assignments and keeps ancestry and outcome', () => {
    expect(
      taskSubagent(
        {
          ...task('failed'),
          taskType: 'local_agent',
          parentTaskId: 'parent',
          toolUseId: 'dispatch',
          usage: { totalTokens: 400, toolUses: 2, durationMs: 1000 },
        },
        undefined,
        {
          name: 'Reviewer',
          prompt: 'Review the change',
          subagent_type: 'code-reviewer',
          model: 'sonnet',
        },
      ),
    ).toMatchObject({
      agentId: 'worker',
      parentAgentId: 'parent',
      parentToolUseId: 'dispatch',
      displayName: 'Reviewer',
      status: 'stopped',
      executionStatus: 'error',
      prompt: 'Review the change',
      model: 'sonnet',
    });
  });
  it('merges hook enrichment without dropping task and display metadata', () => {
    const current = taskSubagent(task(), undefined, {
      name: 'Reviewer',
      prompt: 'Review',
    });
    expect(
      mergeClaudeSubagent(current, {
        agentId: 'worker',
        agentType: 'reviewer',
        status: 'started',
        timestamp: 'later',
        transcriptPath: '/child.jsonl',
      }),
    ).toMatchObject({
      taskId: 'worker',
      displayName: 'Reviewer',
      prompt: 'Review',
      transcriptPath: '/child.jsonl',
    });
  });
});
