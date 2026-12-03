import { transcriptNotice } from '../agent-runtime/transcript-notice.js';
import type { ClaudeTranscriptItem } from '../claude-runtime/claude-runtime.types.js';
import { codexAgentTaskTitle, record, textValue } from './codex-subagents.js';

/** Codex reports child launches and outcomes separately from collaboration tool receipts. */
export function codexSubagentActivity(raw: Record<string, unknown>, timestamp: string): ClaudeTranscriptItem | undefined {
  if (raw.type !== 'subAgentActivity' && raw.type !== 'SubAgentActivity') return;
  const id = textValue(raw.id);
  const agentId = textValue(raw.agentThreadId ?? raw.agent_thread_id);
  if (!id || !agentId || !/^[\w-]{1,256}$/.test(agentId)) return;
  const model = textValue(raw.model);
  const agentPath = textValue(raw.agentPath ?? raw.agent_path);
  const name = codexAgentTaskTitle({ agentType: 'agent', agentPath });
  if (raw.kind === 'started') return {
    id: id + ':tool_use', toolUseId: id, sourceMessageId: id, timestamp, kind: 'tool_use',
    toolName: 'Agent', toolKind: 'task_agent', toolDisplayName: 'Agent',
    toolInput: { description: name, agent_path: agentPath, reasoning_effort: raw.reasoningEffort ?? raw.reasoning_effort },
    nativeTask: { agentId, provider: 'codex', model, status: 'running' },
  };
  const status = raw.kind === 'completed' ? 'completed' : raw.kind === 'interrupted' ? 'stopped' :
    raw.kind === 'failed' ? 'error' : undefined;
  if (!status) return;
  const detail = textValue(raw.message)?.slice(0, 4000);
  const action = status === 'completed' ? 'finished' : status === 'error' ? 'failed' : 'stopped';
  return {
    id, timestamp, nativeTask: { agentId, provider: 'codex', model, status, detail },
    ...transcriptNotice('agent', (name || 'Agent') + ' ' + action, detail,
      status === 'completed' ? 'success' : status === 'error' ? 'danger' : 'info'),
  };
}

export function codexInterruption(id: string, timestamp: string, reason?: unknown, child = false): ClaudeTranscriptItem {
  const title = reason === 'replaced' ? 'Turn superseded' : reason === 'interrupted'
    ? child ? 'Agent interrupted' : 'Stopped by user' : 'Codex stopped';
  return { id: 'codex-interruption:' + id, timestamp, ...transcriptNotice('interruption', title) };
}

export function codexModelReroute(id: string, timestamp: string, data: Record<string, unknown>): ClaudeTranscriptItem | undefined {
  const to = textValue(data.toModel ?? data.to_model);
  const from = textValue(data.fromModel ?? data.from_model);
  if (!to || to === from) return;
  return { id: 'codex-reroute:' + id, timestamp,
    ...transcriptNotice('model', 'Codex switched models', from ? from + ' → ' + to : to, 'warning') };
}

export function codexPlanUpdate(id: string, timestamp: string, data: Record<string, unknown>): ClaudeTranscriptItem | undefined {
  if (!Array.isArray(data.plan)) return;
  const steps = data.plan.slice(0, 24).flatMap(value => {
    const step = record(value);
    const title = textValue(step.step)?.slice(0, 160).replace(/\s+/g, ' ');
    if (!title) return [];
    const status = step.status === 'completed' ? 'Done' : step.status === 'inProgress' ? 'In progress' : 'Pending';
    return [status + ' · ' + title];
  });
  if (!steps.length) return;
  const explanation = textValue(data.explanation)?.slice(0, 400);
  return { id: 'codex-plan:' + id, timestamp,
    ...transcriptNotice('notification', 'Plan updated', [explanation, ...steps].filter(Boolean).join('\n')) };
}
