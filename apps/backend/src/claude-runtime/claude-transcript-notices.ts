import { asRecord } from '../agent-runtime/agent-tool-normalization.js';
import { transcriptNotice } from '../agent-runtime/transcript-notice.js';
import { claudeAgentMessage } from './claude-agent-message.js';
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

export function claudeTaskNotice(
  raw: unknown, taskLabel?: string, agent = false,
): SystemDisplay | undefined {
  const task = asRecord(raw);
  const taskId = nativeId(task.task_id);
  const status = task.status === 'failed' ? 'error' : task.status === 'killed' ? 'stopped' : task.status;
  if (!taskId || (status !== 'running' && status !== 'completed' && status !== 'error' && status !== 'stopped')) return;
  const toolUseId = nativeId(task.tool_use_id);
  const label = taskLabel || text(task.description);
  const summary = text(task.summary).slice(0, 4000);
  const name = agent ? 'Agent' : 'Background task';
  const outcome = status === 'running' ? 'started' : status === 'completed' ? 'finished' : status === 'error' ? 'failed' : 'stopped';
  return {
    ...transcriptNotice(agent ? 'agent' : 'background', name + ' ' + outcome,
      [label, summary === label ? '' : summary].filter(Boolean).join('\n'), status === 'error' ? 'danger' :
        status === 'completed' ? 'success' : 'info'),
    claudeTaskNotice: { taskId, status, toolUseId, summary },
    ...(agent ? { nativeTask: { agentId: taskId, provider: 'claude', status, detail: summary } } : {}),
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
  if (agentMessage) {
    const action = agentMessage.messageType === 'result' ? 'a final response' : 'a message';
    const notice = transcriptNotice('agent', 'Received ' + action + ' from ' + agentMessage.sender + '.');
    // The desktop paginates long message bodies independently.
    return { ...notice, agentMessage,
      content: notice.content + '\n\n' + (agentMessage.body ?? 'The message body is unavailable.') };
  }

  const task = /^<task-notification>([\s\S]*?)<\/task-notification>(?:\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>)?$/.exec(value);
  if (task) {
    const body = task[1];
    const result = claudeTaskNotice({
      task_id: tag(body, 'task-id'),
      tool_use_id: tag(body, 'tool-use-id'),
      status: tag(body, 'status'),
      summary: tag(body, 'summary') || tag(body, 'result'),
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
        return claudeTaskNotice(data, undefined, data.task_type === 'local_agent' || !!data.subagent_type);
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
  if (!items.some(item => item.claudeTaskNotice)) return items;
  const launches = new Set<string>();
  const childIds = new Set<string>();
  for (const item of items) {
    if (!item.toolUseId) continue;
    if (item.kind === 'tool_use' && item.toolKind === 'task_agent') launches.add(item.toolUseId);
    if (item.kind !== 'tool_result' || !launches.has(item.toolUseId)) continue;
    const result = asRecord(item.providerToolResult);
    const id = nativeId(result.agentId ?? result.agent_id ?? /\bagentId:\s*([\w-]+)/.exec(item.content ?? '')?.[1]);
    if (id) childIds.add(id);
  }
  const recent = new Map<string, ClaudeTranscriptItem>();
  return items.flatMap(item => {
    const task = item.claudeTaskNotice;
    if (!task) return [item];
    const key = claudeNoticeAlias(item)!;
    const previous = recent.get(key);
    if (previous && Math.abs(Date.parse(item.timestamp) - Date.parse(previous.timestamp)) < 10_000) return [];
    recent.set(key, item);
    if (recent.size > 128) recent.delete(recent.keys().next().value!);
    if (item.nativeTask || (!childIds.has(task.taskId) && !(task.toolUseId && launches.has(task.toolUseId)))) return [item];
    return {
      ...item,
      ...claudeTaskNotice({
        task_id: task.taskId, status: task.status, tool_use_id: task.toolUseId, summary: task.summary,
      }, undefined, true),
    };
  });
}

export function claudeNoticeAlias(item: ClaudeTranscriptItem): string | undefined {
  const task = item.claudeTaskNotice;
  if (task) return 'task:' + task.taskId + ':' + task.status;
  if (item.notice?.kind === 'interruption') return 'interruption';
}
