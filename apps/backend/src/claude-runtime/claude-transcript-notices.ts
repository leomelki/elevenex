import { asRecord } from '../agent-runtime/agent-tool-normalization.js';
import { transcriptNotice } from '../agent-runtime/transcript-notice.js';
import { claudeAgentMessage } from './claude-agent-message.js';
import { claudeAgentReceipt, claudeControlTarget, linkClaudeControl } from './claude-subagents.js';
import type { ClaudeTranscriptItem } from './claude-runtime.types.js';

type UserMessageContext = {
  origin?: unknown;
  isSynthetic?: boolean;
  isCompactSummary?: boolean;
};
type UserDisplay = Pick<ClaudeTranscriptItem, 'kind' | 'content' | 'isSynthetic' | 'notice' | 'isError' | 'agentMessage' | 'claudeTaskNotice'>;
type SystemDisplay = Omit<UserDisplay, 'kind'> & Pick<ClaudeTranscriptItem, 'nativeTask'> & { kind: 'system' };
const nativeId = (value: unknown) =>
  typeof value === 'string' && /^[\w-]{1,256}$/.test(value) ? value : undefined;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const tag = (body: string, name: string) =>
  new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>').exec(body)?.[1]?.trim();

export function claudeAgentMessageDisplay(agentMessage: NonNullable<ClaudeTranscriptItem['agentMessage']>, name?: string): UserDisplay {
  const action = agentMessage.messageType === 'result' ? 'a final response' : 'a message';
  const readable = name || (/^[a-f0-9]{12,}$/i.test(agentMessage.sender) ? undefined : agentMessage.sender);
  const notice = transcriptNotice('agent', 'Received ' + action + ' from ' + (readable ?? 'an agent'), undefined, 'info', {
    delivery: agentMessage.messageType === 'result' ? 'completed' : 'message',
    ...(readable ? { name: readable } : {}), ...(agentMessage.body ? {} : { withheld: true as const }),
  });
  return { ...notice, agentMessage,
    content: notice.content + '\n\n' + (agentMessage.body ?? 'The message body is unavailable.') };
}

export function claudeTaskNotice(
  raw: unknown, taskLabel?: string, agentId?: string,
): SystemDisplay | undefined {
  const task = asRecord(raw);
  const taskId = nativeId(task.task_id);
  const status = task.status === 'failed' ? 'error' : task.status === 'killed' ? 'stopped' : task.status;
  if (!taskId || (status !== 'running' && status !== 'completed' && status !== 'error' && status !== 'stopped')) return;
  const toolUseId = nativeId(task.tool_use_id);
  const label = taskLabel || text(task.description);
  const summary = text(task.summary).slice(0, 4000);
  const result = text(task.result).trim();
  const name = agentId ? 'Agent' : 'Background task';
  const outcome = status === 'running' ? 'started' : status === 'completed' ? 'finished' : status === 'error' ? 'failed' : 'stopped';
  // A settled agent's report is delivered to the turn. Its label leads the
  // detail for older desktops and names the sender on current ones.
  const notice = transcriptNotice(agentId ? 'agent' : 'background', name + ' ' + outcome,
      [label, summary === label ? '' : summary].filter(Boolean).join('\n'), status === 'error' ? 'danger' :
        status === 'completed' ? 'success' : 'info',
      agentId && status !== 'running' ? { delivery: status === 'error' ? 'failed' : status, ...(label ? { name: label } : {}) } : undefined);
  return {
    ...notice,
    ...(result && result !== summary ? { content: notice.content + '\n\n' + result } : {}),
    claudeTaskNotice: { taskId, status, toolUseId, summary, ...(result ? { result } : {}) },
    ...(agentId ? { nativeTask: { agentId, provider: 'claude', status, detail: summary || result.slice(0, 4000) } } : {}),
  };
}

/** Some SDK "user" messages are conversation context or tool lifecycle events. */
export function claudeUserDisplay(content: string, context: UserMessageContext): UserDisplay | null {
  const value = content.trimEnd();
  const origin = asRecord(context.origin).kind;
  const marked = context.isSynthetic === true;
  if (context.isCompactSummary) return null;
  if (origin === 'human' && !marked) return { kind: 'user', content };

  if (/^\[Request interrupted by user(?: for tool use)?\]$/.test(value))
    return transcriptNotice('interruption', 'Stopped by user');

  const agentMessage = claudeAgentMessage(value, context.origin);
  if (agentMessage) return claudeAgentMessageDisplay(agentMessage);

  const task = /^<task-notification>([\s\S]*?)<\/task-notification>(?:\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>)?$/.exec(value);
  if (task) {
    const body = task[1];
    const result = claudeTaskNotice({
      task_id: tag(body, 'task-id'),
      tool_use_id: tag(body, 'tool-use-id'),
      status: tag(body, 'status'),
      summary: tag(body, 'summary'), result: tag(body, 'result'),
    });
    if (result) return result;
  }

  if (value === 'No response requested.') return transcriptNotice('notification', 'No response requested');
  if (value.startsWith("The user doesn't want to take this action right now.") ||
      value.startsWith("The user doesn't want to proceed with this tool use.") ||
      value.startsWith('Permission for this tool use was denied.') ||
      (marked && value.startsWith('Permission to use ')))
    return transcriptNotice('permission', 'Tool use declined', value);

  const command = /^<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>$/.exec(value);
  if (command) return transcriptNotice('notification', 'Command output', command[2], command[1] === 'stderr' ? 'warning' : 'info');

  if (origin === 'task-notification') return transcriptNotice('background', 'Background task update', value);
  if (origin === 'auto-continuation' || origin === 'coordinator' || origin === 'observer-activity')
    return transcriptNotice('notification', 'Claude continued automatically');
  if (marked) {
    const directory = /^Base directory for this skill:\s*([^\r\n]+)/.exec(value)?.[1];
    const skill = /^<skill_content name="([^"<>]+)">/.exec(value)?.[1] ??
      directory?.trim().split(/[\\/]/).filter(Boolean).at(-1);
    if (skill) return transcriptNotice('skill', 'Loaded skill ' + skill);
    // Unknown synthetic messages can carry internal prompt context.
    return null;
  }
  return { kind: 'user', content };
}

/** Shared by the SDK message stream and the subset of system records Claude saves. */
export function claudeSystemDisplay(value: unknown): SystemDisplay | undefined {
  const row = asRecord(value);
  const data = { ...asRecord(row.message), ...row };
  const notice = transcriptNotice;
  switch (data.subtype) {
    case 'compact_boundary': {
      const meta = asRecord(data.compact_metadata ?? data.compactMetadata);
      const before = meta.pre_tokens ?? meta.preTokens;
      const after = meta.post_tokens ?? meta.postTokens;
      const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      const detail = tokens(before) && tokens(after) ? before + ' → ' + after + ' tokens' :
        tokens(before) ? before + ' tokens before compaction' : '';
      return notice('compaction', 'Context compacted', detail);
    }
    case 'status':
      if (data.compact_result === 'failed') return notice('compaction', 'Context compaction failed', data.compact_error, 'danger');
      return;
    case 'local_command_output':
      if (text(data.content).trim()) return notice('notification', 'Command output', data.content);
      return;
    case 'permission_denied':
      return notice('permission', 'Tool use denied', [text(data.tool_name), text(data.message || data.decision_reason)].filter(Boolean).join('\n'), 'warning');
    case 'hook_response':
      if (data.outcome === 'error' || data.outcome === 'cancelled')
        return notice('hook', data.outcome === 'error' ? 'Hook failed' : 'Hook cancelled',
          [text(data.hook_name), text(data.stderr || data.output || data.stdout)].filter(Boolean).join('\n'), data.outcome === 'error' ? 'danger' : 'warning');
      return;
    case 'api_error':
    case 'api_retry':
      if (data.subtype === 'api_retry' || data.retryAttempt !== undefined || data.retryInMs !== undefined) {
        const attempt = data.attempt ?? data.retryAttempt;
        const max = data.max_retries ?? data.maxRetries;
        const detail = typeof attempt === 'number' && attempt > 0
          ? 'Attempt ' + attempt + (typeof max === 'number' && max >= attempt ? ' of ' + max : '') : '';
        const error = data.error;
        return notice('retry', 'Retrying provider request',
          [detail, text(error) || text(asRecord(error).message)].filter(Boolean).join('\n'), 'warning');
      }
      return;
    case 'notification':
      if (text(data.text).trim() && data.priority !== 'low') return notice('notification', 'Claude notification', data.text,
        data.priority === 'high' || data.priority === 'immediate' ? 'warning' : 'info');
      return;
    case 'informational':
      if (text(data.content).trim()) return notice('notification', 'Claude notice', data.content, data.level === 'warning' ? 'warning' : 'info');
      return;
    case 'memory_recall':
      if (Array.isArray(data.memories) && data.memories.length)
        return notice('notification', 'Recalled ' + data.memories.length + (data.memories.length === 1 ? ' memory' : ' memories'));
      return;
    case 'model_refusal_fallback':
      return notice('model', data.direction === 'revert' ? 'Restored model' : 'Switched model',
        data.content || [data.original_model, data.fallback_model].filter(Boolean).join(' → '), 'warning');
    case 'model_refusal_no_fallback':
      return notice('model', 'Model declined the request', data.content, 'warning');
    case 'task_notification':
      if (!data.skip_transcript && !data.ambient)
        return claudeTaskNotice(data, undefined, data.task_type === 'local_agent' || data.subagent_type ? nativeId(data.task_id) : undefined);
      return;
    case 'task_started':
      if (data.is_backgrounded === true && !data.skip_transcript && !data.ambient &&
          data.task_type !== 'local_agent' && !data.subagent_type)
        return claudeTaskNotice({ ...data, status: 'running' });
      return;
    case 'plugin_install':
      if (data.status === 'failed') return notice('notification', 'Plugin installation failed',
        [text(data.name), text(data.error)].filter(Boolean).join('\n'), 'danger');
      return;
    case 'mirror_error':
      return notice('notification', 'Transcript sync failed', data.error, 'warning');
  }
}

/** Match saved task completions against their tool identity, even after a restart. */
export function linkClaudeTaskNotices(items: ClaudeTranscriptItem[]): ClaudeTranscriptItem[] {
  if (!items.some(item => item.claudeTaskNotice || item.toolKind === 'task_agent')) return items;
  const launches = new Map<string, ClaudeTranscriptItem>();
  const receipts = new Map<string, NonNullable<ClaudeTranscriptItem['nativeTask']>>();
  const names = new Map<string, string | undefined>();
  const labels = new Map<string, string>();
  for (const item of items) {
    if (!item.toolUseId) continue;
    if (item.kind === 'tool_use' && item.toolKind === 'task_agent') launches.set(item.toolUseId, item);
    if (item.kind !== 'tool_result' || !launches.has(item.toolUseId)) continue;
    const receipt = claudeAgentReceipt(item.providerToolResult, item.content ?? '', item.isError);
    if (receipt) {
      const id = receipt.agentId;
      receipts.set(item.toolUseId, receipt);
      const { name, description } = asRecord(launches.get(item.toolUseId)?.toolInput);
      if (typeof name === 'string') names.set(name, names.has(name) && names.get(name) !== id ? undefined : id);
      const label = text(name) || text(description);
      if (label) labels.set(id, label);
    }
  }
  const ids = new Set([...receipts.values()].map(receipt => receipt.agentId));
  const recent = new Map<string, number>();
  const rows: ClaudeTranscriptItem[] = [];
  for (const item of items) {
    const task = item.claudeTaskNotice;
    if (!task) {
      const message = item.agentMessage;
      const senderId = message?.senderId;
      const owner = senderId && (ids.has(senderId) ? senderId : names.get(senderId));
      if (message && owner) {
        rows.push({ ...item, ...claudeAgentMessageDisplay({ ...message, senderId: owner }, labels.get(owner)) });
        continue;
      }
      const receipt = item.toolUseId ? receipts.get(item.toolUseId) : undefined;
      const target = claudeControlTarget(item);
      const addressed = target && (ids.has(target) ? target : names.get(target));
      rows.push(receipt && item.kind === 'tool_result' ? { ...item, nativeTask: receipt } :
        receipt && item.kind === 'tool_use' && item.toolKind === 'task_agent'
          ? { ...item, nativeTask: { agentId: receipt.agentId, provider: 'claude', model: receipt.model } } :
        addressed ? linkClaudeControl(item, addressed) : item);
      continue;
    }
    const agentId = (task.toolUseId && receipts.get(task.toolUseId)?.agentId) || item.nativeTask?.agentId ||
      (ids.has(task.taskId) || (task.toolUseId && launches.has(task.toolUseId)) ? task.taskId : undefined);
    const linked = agentId && item.nativeTask?.agentId !== agentId ? {
      ...item, ...claudeTaskNotice({
        task_id: task.taskId, status: task.status, tool_use_id: task.toolUseId, summary: task.summary, result: task.result,
      }, undefined, agentId),
    } : item;
    const key = claudeNoticeAlias(item)!;
    const index = recent.get(key);
    if (index !== undefined && Math.abs(Date.parse(item.timestamp) - Date.parse(rows[index].timestamp)) < 10_000) {
      const previous = rows[index];
      if (task.result && !previous.claudeTaskNotice?.result)
        rows[index] = { ...linked, id: previous.id, timestamp: previous.timestamp };
      continue;
    }
    recent.set(key, rows.length);
    if (recent.size > 128) recent.delete(recent.keys().next().value!);
    rows.push(linked);
  }
  return rows;
}

export function claudeNoticeAlias(item: ClaudeTranscriptItem): string | undefined {
  const task = item.claudeTaskNotice;
  if (task) return 'task:' + task.taskId + ':' + task.status;
  if (item.notice?.kind === 'interruption') return 'interruption';
}
