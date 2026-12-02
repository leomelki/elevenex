import type {
  ClaudeSubagentState,
  ClaudeTaskState,
  ClaudeTranscriptItem,
} from './claude-runtime.types.js';
import { asRecord } from '../agent-runtime/agent-tool-normalization.js';

export const MAX_SETTLED_CLAUDE_TASKS = 200;
export const isLiveClaudeTask = (
  task: Pick<ClaudeTaskState, 'status'>,
): boolean => ['pending', 'running', 'paused'].includes(task.status);

/** Claude keeps the actual child reply in the structured receipt. The text
 * mirror sent to the parent can wrap it in routing instructions and usage. */
export function claudeAgentReceipt(raw: unknown, content: string, failed = false): ClaudeTranscriptItem['nativeTask'] {
  const data = asRecord(raw);
  const id = data.agentId ?? data.agent_id ?? /\bagentId:\s*([\w-]+)/.exec(content)?.[1];
  if (typeof id !== 'string' || !/^[\w-]{1,256}$/.test(id)) return;
  const asynchronous = data.status !== 'completed' && (data.isAsync === true || data.status === 'async_launched' ||
    (!content.startsWith('[Subagent hand-back]') && /async agent|(?:working|running) in (?:the )?background|still running/i.test(content)));
  const status = failed ? 'error' : asynchronous ? 'running' : 'completed';
  const model = typeof data.resolvedModel === 'string' ? data.resolvedModel.trim() : '';
  let detail: string | undefined;
  if (status !== 'running') {
    const report = Array.isArray(data.content) ? data.content.flatMap(block => {
      const part = asRecord(block);
      return part.type === 'text' && typeof part.text === 'string' ? [part.text] : [];
    }).join('\n\n').trim() : '';
    detail = report || content.replace(/\s*<usage>[^<]*<\/usage>\s*$/i, '')
      .replace(/(?:^|\n)agentId:[^\n]*\s*$/i, '').trim();
    // Older saved receipts may retain only the model-facing mirror. Unwrap
    // its complete frame, leaving ordinary mentions of a hand-back untouched.
    if (!report && detail.startsWith('[Subagent hand-back]')) {
      const frame = /^\[Subagent hand-back\] [^\n]* The report follows:\r?\n(?=  )/.exec(detail);
      if (frame) detail = detail.slice(frame[0].length).replace(/^  /gm, '').trimEnd();
    }
  }
  return {
    agentId: id, provider: 'claude', status,
    ...(model && model.length <= 160 ? { model } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** Both tools can address things other than local agents. Only promote a call
 * when its target matches a verified child ID or an unambiguous launch name. */
export function claudeControlTarget(item: ClaudeTranscriptItem): string | undefined {
  if (item.kind !== 'tool_use') return;
  const tool = item.providerToolName ?? item.toolName;
  const input = asRecord(item.toolInput);
  const target = tool === 'SendMessage' ? input.to ?? input.recipient : tool === 'TaskStop' ? input.task_id : undefined;
  return typeof target === 'string' && target.length <= 256 ? target : undefined;
}

export function linkClaudeControl(item: ClaudeTranscriptItem, id: string): ClaudeTranscriptItem {
  const input = asRecord(item.toolInput);
  return { ...item, toolKind: 'agent_collaboration', toolInput: { ...input, id, message: input.message ?? input.content } };
}

/** Reconstruct only children whose ownership the SDK has verified. A dispatch
 * acknowledgment carries no evidence that a background child finished. */
export function savedClaudeSubagents(ids: readonly string[], history: readonly ClaudeTranscriptItem[]): ClaudeSubagentState[] {
  const children = new Map<string, ClaudeSubagentState>(ids.map(agentId => [agentId, {
    agentId, agentType: 'agent', status: 'stopped', executionStatus: 'unavailable', timestamp: new Date(0).toISOString(),
  }]));
  const calls = new Map<string, ClaudeTranscriptItem>();
  const outcomes = new Map<string, ClaudeTranscriptItem>();
  for (const item of history) {
    if (item.kind === 'system') {
      const id = item.nativeTask?.agentId ?? (item.agentMessage?.messageType === 'result' ? item.agentMessage.senderId : undefined);
      if (id && children.has(id) && item.nativeTask?.status !== 'running') outcomes.set(id, item);
    }
    if (!item.toolUseId) continue;
    if (item.kind === 'tool_use' && item.toolKind === 'task_agent') calls.set(item.toolUseId, item);
    if (item.kind !== 'tool_result') continue;
    const call = calls.get(item.toolUseId);
    if (!call) continue;
    const receipt = item.nativeTask ?? claudeAgentReceipt(item.providerToolResult, item.content ?? '', item.isError);
    if (!receipt || !children.has(receipt.agentId)) continue;
    const id = receipt.agentId;
    const input = asRecord(call.providerToolInput ?? call.toolInput);
    const name = input.name ?? input.description;
    children.set(id, {
      agentId: id, agentType: typeof input.subagent_type === 'string' ? input.subagent_type : 'agent',
      displayName: typeof name === 'string' ? name : undefined,
      prompt: typeof input.prompt === 'string' ? input.prompt : undefined,
      model: receipt.model ?? (typeof input.model === 'string' ? input.model : undefined),
      parentToolUseId: item.toolUseId, startedAt: call.timestamp, timestamp: item.timestamp,
      status: 'stopped', executionStatus: item.isError ? 'error' : receipt.status === 'running' ? 'unavailable' : 'completed',
      lastAssistantMessage: receipt.detail,
    });
  }
  for (const [id, row] of outcomes) {
    const child = children.get(id)!;
    if (child.startedAt && Date.parse(row.timestamp) < Date.parse(child.startedAt)) continue;
    const status = row.nativeTask?.status;
    child.executionStatus = status === 'stopped' ? 'interrupted' : status ?? 'completed';
    child.lastAssistantMessage = row.claudeTaskNotice?.result ?? row.agentMessage?.body ??
      (row.nativeTask?.status === 'completed' ? child.lastAssistantMessage : undefined) ??
      row.nativeTask?.detail ?? child.lastAssistantMessage;
    child.completedAt = row.timestamp;
    child.timestamp = row.timestamp;
  }
  return [...children.values()];
}

/** Undefined fields are patches, not deletions. Old runs must never revive a worker. */
export function mergeClaudeTask(
  existing: ClaudeTaskState | undefined,
  patch: Partial<ClaudeTaskState> &
    Pick<ClaudeTaskState, 'taskId' | 'updatedAt'>,
  started = false,
): ClaudeTaskState {
  if (existing?.runId && patch.runId && patch.runId < existing.runId)
    return existing;
  const newRun = Boolean(
    existing && patch.runId && patch.runId !== existing.runId,
  );
  const fields = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  );
  const task = {
    ...existing,
    ...fields,
    status: patch.status ?? existing?.status ?? 'pending',
    startedAt: newRun
      ? patch.updatedAt
      : (existing?.startedAt ?? patch.startedAt ?? patch.updatedAt),
  } as ClaudeTaskState;
  if (
    existing &&
    !isLiveClaudeTask(existing) &&
    !newRun &&
    !started &&
    isLiveClaudeTask(task)
  )
    task.status = existing.status;
  if (newRun) {
    task.endTime = undefined;
    task.error = patch.error;
    task.usage = patch.usage;
    task.summary = patch.summary;
  }
  return task;
}

/** Keep every live worker; history bounds must not become execution limits. */
export function retainClaudeTasks<T>(
  items: T[],
  live: (item: T) => boolean,
  maxSettled = MAX_SETTLED_CLAUDE_TASKS,
): T[] {
  let settled = 0;
  return items.filter((item) => live(item) || settled++ < maxSettled);
}

export function mergeClaudeSubagent(
  existing: ClaudeSubagentState | undefined,
  patch: ClaudeSubagentState,
): ClaudeSubagentState {
  if (existing?.runId && patch.runId && patch.runId < existing.runId)
    return existing;
  return {
    ...existing,
    ...Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ),
  } as ClaudeSubagentState;
}

export function taskSubagent(
  task: ClaudeTaskState,
  existing?: ClaudeSubagentState,
  assignment?: Record<string, unknown>,
): ClaudeSubagentState {
  const live = isLiveClaudeTask(task);
  const executionStatus: ClaudeSubagentState['executionStatus'] = {
    pending: 'pending',
    running: 'running',
    paused: 'paused',
    unavailable: 'unavailable',
    completed: 'completed',
    failed: 'error',
    killed: 'interrupted',
    stopped: 'interrupted',
  }[task.status] as ClaudeSubagentState['executionStatus'];
  const text = (key: string): string | undefined =>
    typeof assignment?.[key] === 'string'
      ? (assignment[key] as string)
      : undefined;
  const result = mergeClaudeSubagent(existing, {
    agentId: task.taskId,
    taskId: task.taskId,
    runId: task.runId,
    agentType:
      task.subagentType ??
      text('subagent_type') ??
      existing?.agentType ??
      'general-purpose',
    displayName: text('name') ?? task.description ?? existing?.displayName,
    parentToolUseId: task.toolUseId ?? existing?.parentToolUseId,
    parentAgentId:
      task.parentTaskId ?? text('parentAgentId') ?? existing?.parentAgentId,
    prompt: task.prompt ?? text('prompt') ?? existing?.prompt,
    model: existing?.model ?? text('model'),
    reasoningEffort: text('effort') ?? existing?.reasoningEffort,
    isBackgrounded: task.isBackgrounded,
    status: live ? 'started' : 'stopped',
    executionStatus,
    startedAt: task.startedAt,
    completedAt: live ? undefined : task.updatedAt,
    lastAssistantMessage: task.summary ?? existing?.lastAssistantMessage,
    lastToolName: task.lastToolName,
    usage: task.usage,
    timestamp: task.updatedAt,
  });
  if (live) result.completedAt = undefined;
  return result;
}

export function claudeVersionAtLeast(
  version: string | undefined,
  minor: number,
  patch: number,
): boolean {
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, actualMinor, actualPatch] = match.slice(1).map(Number);
  return (
    major > 2 ||
    (major === 2 &&
      (actualMinor > minor || (actualMinor === minor && actualPatch >= patch)))
  );
}
