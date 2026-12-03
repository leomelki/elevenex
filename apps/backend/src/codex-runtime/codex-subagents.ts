import type {
  ClaudeSubagentState,
  ClaudeTranscriptItem,
} from '../claude-runtime/claude-runtime.types.js';

type RecordValue = Record<string, unknown>;
export function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}
export function textValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
/** Fernet transport envelopes are not a readable assignment or assistant response. */
export function readableText(value: unknown): string | undefined {
  const text = textValue(value);
  return text && !/^gAAAAA[A-Za-z0-9_-]{100,}={0,2}$/.test(text.trim())
    ? text
    : undefined;
}

/** Full paths and short names are usable only while each has a unique owner. */
export function indexCodexAgentPath(aliases: Map<string, string | undefined>, path: string | undefined, id: string): void {
  if (!path) return;
  for (const key of [path, path.split('/').at(-1)]) {
    if (key) aliases.set(key, aliases.has(key) && aliases.get(key) !== id ? undefined : id);
  }
}

/** Some Codex transports encrypt the assignment while retaining its routing
 * fields. Keep the receiver and any readable blocks for the desktop. */
export function readableCollaborationInput(input: RecordValue): RecordValue {
  const clean = { ...input };
  for (const key of ['message', 'prompt', 'description']) {
    if (typeof clean[key] === 'string' && !readableText(clean[key])) delete clean[key];
  }
  if (Array.isArray(clean.items)) clean.items = clean.items.filter(item => {
    const block = record(item);
    return block.type !== 'encrypted_content' && !(typeof block.text === 'string' && !readableText(block.text));
  });
  return clean;
}

/** A saved spawn function and its lifecycle notification can have distinct
 * item IDs but share one call ID. The function owns the card and receipt. */
export function mergeCodexSpawnActivities(items: ClaudeTranscriptItem[]): ClaudeTranscriptItem[] {
  const calls = new Map<string, ClaudeTranscriptItem>();
  const activities = new Map<string, ClaudeTranscriptItem>();
  for (const item of items) {
    if (item.kind !== 'tool_use' || !item.toolUseId) continue;
    if (collaborationTool(item.providerToolName ?? item.toolName) === 'spawn_agent')
      calls.set(item.toolUseId, item);
    else if (item.toolKind === 'task_agent' && item.nativeTask?.provider === 'codex')
      activities.set(item.toolUseId, item);
  }
  if (!activities.size || !calls.size) return items;
  return items.flatMap(item => {
    const id = item.toolUseId;
    if (!id || !calls.has(id) || !activities.has(id)) return [item];
    const activity = activities.get(id)!;
    if (item === activity) return [];
    if (item !== calls.get(id)) return [item];
    const input = record(item.toolInput);
    const metadata = record(activity.toolInput);
    return [{ ...item, nativeTask: activity.nativeTask, toolInput: {
      ...metadata, ...input, description: input.prompt ?? metadata.description ?? input.description,
    } }];
  });
}
function json(value: unknown): RecordValue {
  try {
    return record(typeof value === 'string' ? JSON.parse(value) : value);
  } catch {
    return {};
  }
}

const TOOLS: Record<string, string> = {
  spawnAgent: 'spawn_agent',
  sendInput: 'send_input',
  resumeAgent: 'resume_agent',
  wait: 'wait',
  waitAgent: 'wait_agent',
  closeAgent: 'close_agent',
  sendMessage: 'send_message',
  followupTask: 'followup_task',
  interruptAgent: 'interrupt_agent',
  listAgents: 'list_agents',
};
export function collaborationTool(value: unknown): string | undefined {
  const name = textValue(value)?.split('.').at(-1);
  return (
    name &&
    (Object.hasOwn(TOOLS, name)
      ? TOOLS[name]
      : Object.values(TOOLS).includes(name)
        ? name
        : undefined)
  );
}
export function executionStatus(
  value: unknown,
): ClaudeSubagentState['executionStatus'] {
  const raw = typeof value === 'string' ? value : Object.keys(record(value))[0];
  switch (raw) {
    case 'pendingInit':
    case 'pending_init':
      return 'pending';
    case 'running':
    case 'active':
    case 'inProgress':
      return 'running';
    case 'completed':
    case 'idle':
      return 'completed';
    case 'interrupted':
      return 'interrupted';
    case 'errored':
    case 'failed':
    case 'systemError':
    case 'error':
      return 'error';
    case 'shutdown':
      return 'closed';
    case 'notFound':
    case 'not_found':
      return 'unavailable';
    default:
      return undefined;
  }
}
export function isAgentActive(agent: ClaudeSubagentState): boolean {
  return agent.status === 'started';
}

/** Prefer the explicit task/path name; generic role names defer to the assignment. */
export function codexAgentTaskTitle(
  agent: Pick<ClaudeSubagentState, 'agentPath' | 'agentType' | 'prompt'>,
): string | undefined {
  const name = agent.agentPath?.split('/').filter(Boolean).at(-1);
  // This projection runs on live state reads; never scan a whole long assignment.
  const assignment = readableText(agent.prompt?.slice(0, 4000))
    ?.split('\n')
    .find((line) => line.trim())
    ?.trim();
  const specificName =
    name &&
    !['agent', 'root', agent.agentType.toLowerCase()].includes(
      name.toLowerCase(),
    );
  const title =
    specificName || !assignment
      ? name
          ?.replace(/[_-]+/g, ' ')
          .replace(/^./, (letter) => letter.toUpperCase())
      : assignment;
  if (!title) return undefined;
  return title.length > 120 ? title.slice(0, 119).trimEnd() + '…' : title;
}

/** Metadata is available without loading a thread's turns or reading its rollout. */
export function subagentThreadMetadata(
  value: unknown,
): Partial<ClaudeSubagentState> {
  const thread = record(value);
  const spawn = record(
    record(record(thread.source).subAgent ?? record(thread.source).subagent)
      .thread_spawn,
  );
  const fields = {
    displayName: textValue(thread.agentNickname ?? spawn.agent_nickname),
    agentType: textValue(thread.agentRole ?? spawn.agent_role),
    agentPath: textValue(thread.agentPath ?? spawn.agent_path),
    model: textValue(thread.model),
    reasoningEffort: textValue(thread.reasoningEffort),
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
}

/** Shared by live protocol events and persisted tool calls. No untrusted path is opened here. */
export class CodexSubagentTracker {
  readonly agents = new Map<string, ClaudeSubagentState>();
  readonly liveItems = new Map<string, Map<string, ClaudeTranscriptItem>>();
  readonly partialLiveHistory = new Set<string>();
  private readonly liveOrder = new Map<
    string,
    { agentId: string; itemId: string; bytes: number }
  >();
  private liveBytes = 0;

  /** Bounded streaming tail across all children; durable history stays in the rollout files. */
  storeItem(agentId: string, item: ClaudeTranscriptItem): void {
    const key = `${agentId}\0${item.id}`;
    const old = this.liveOrder.get(key);
    if (old) {
      this.liveBytes -= old.bytes;
      this.liveOrder.delete(key);
    }
    const content = item.content;
    const bytes =
      256 +
      (content?.length ?? 0) * 2 +
      JSON.stringify(item.providerToolInput ?? item.toolInput ?? null).length *
        2;
    const items =
      this.liveItems.get(agentId) ?? new Map<string, ClaudeTranscriptItem>();
    if (bytes > 16 * 1024 * 1024) {
      this.partialLiveHistory.add(agentId);
      items.delete(item.id);
      return;
    }
    const existing = items.get(item.id);
    items.set(item.id, {
      ...item,
      ...(content !== undefined ? { content } : {}),
      timestamp: existing?.timestamp ?? item.timestamp,
    });
    this.liveItems.set(agentId, items);
    this.liveOrder.set(key, { agentId, itemId: item.id, bytes });
    this.liveBytes += bytes;
    while (this.liveBytes > 16 * 1024 * 1024 || this.liveOrder.size > 1200) {
      const oldestKey = this.liveOrder.keys().next().value!;
      const oldest = this.liveOrder.get(oldestKey)!;
      this.partialLiveHistory.add(oldest.agentId);
      this.liveItems.get(oldest.agentId)?.delete(oldest.itemId);
      this.liveBytes -= oldest.bytes;
      this.liveOrder.delete(oldestKey);
    }
  }

  upsert(
    agentId: string,
    patch: Partial<ClaudeSubagentState>,
    timestamp: string,
  ): ClaudeSubagentState {
    const old = this.agents.get(agentId);
    const next = {
      agentId,
      agentType: 'agent',
      status: 'started' as const,
      startedAt: timestamp,
      ...old,
      ...patch,
      timestamp,
    };
    if (next.executionStatus) {
      next.status = ['pending', 'running', 'waiting'].includes(
        next.executionStatus,
      )
        ? 'started'
        : 'stopped';
      if (next.status === 'stopped')
        next.completedAt = patch.completedAt ?? old?.completedAt ?? timestamp;
      else next.completedAt = undefined;
    }
    this.agents.set(agentId, next);
    return next;
  }

  collaboration(
    raw: RecordValue,
    timestamp: string,
    rootId: string,
  ): ClaudeSubagentState[] {
    const tool = collaborationTool(raw.tool);
    if (!tool) return [];
    const sender = textValue(raw.senderThreadId) ?? rootId;
    const states = record(raw.agentsStates);
    const ids = new Set<string>([
      ...(Array.isArray(raw.receiverThreadIds)
        ? raw.receiverThreadIds.filter(
            (id): id is string => typeof id === 'string' && !!id,
          )
        : []),
      ...Object.keys(states),
    ]);
    const changed: ClaudeSubagentState[] = [];
    for (const id of ids) {
      if (id === rootId || id === sender) continue;
      const old = this.agents.get(id);
      // Only a spawn creates a relationship. Other tools may address existing agents.
      if (!old && tool !== 'spawn_agent') continue;
      const state = record(states[id]);
      const status =
        executionStatus(state.status) ??
        (raw.status !== 'failed' &&
        raw.status !== 'inProgress' &&
        tool === 'close_agent'
          ? 'closed'
          : undefined);
      changed.push(
        this.upsert(
          id,
          {
            ...(tool === 'spawn_agent'
              ? {
                  parentAgentId: sender === rootId ? undefined : sender,
                  parentToolUseId: textValue(raw.id) ?? old?.parentToolUseId,
                  prompt: readableText(raw.prompt) ?? old?.prompt,
                  model: textValue(raw.model) ?? old?.model,
                  reasoningEffort:
                    textValue(raw.reasoningEffort) ?? old?.reasoningEffort,
                  ...(!old ? { executionStatus: 'pending' as const } : {}),
                }
              : {}),
            ...(status ? { executionStatus: status } : {}),
            ...(textValue(state.message)
              ? { lastAssistantMessage: textValue(state.message) }
              : {}),
          },
          timestamp,
        ),
      );
    }
    return changed;
  }

  restore(
    history: ClaudeTranscriptItem[],
    rootId: string,
    senderId = rootId,
    aliases: ReadonlyMap<string, string | undefined> = new Map(),
  ): void {
    const calls = new Map<string, ClaudeTranscriptItem>();
    const targets = new Map(aliases);
    for (const item of history) {
      const task = item.nativeTask;
      if (task?.provider === 'codex' && task.agentId !== rootId && task.agentId !== senderId) {
        const old = this.agents.get(task.agentId);
        if (item.kind === 'tool_use' && !old) {
          const input = record(item.toolInput);
          indexCodexAgentPath(targets, textValue(input.agent_path), task.agentId);
          this.upsert(task.agentId, {
            parentAgentId: senderId === rootId ? undefined : senderId,
            parentToolUseId: item.toolUseId,
            agentPath: textValue(input.agent_path),
            model: task.model,
            reasoningEffort: textValue(input.reasoning_effort),
            executionStatus: 'running',
            startedAt: item.timestamp,
          }, item.timestamp);
        } else if (item.kind === 'system' && old && task.status && item.timestamp >= old.timestamp) {
          this.upsert(task.agentId, {
            executionStatus: task.status === 'stopped' ? 'interrupted' : task.status,
            ...(task.detail ? { lastAssistantMessage: task.detail } : {}),
          }, item.timestamp);
        }
      }
      if (item.kind === 'tool_use' && item.toolUseId)
        calls.set(item.toolUseId, item);
      if (item.kind !== 'tool_result' || !item.toolUseId) continue;
      const call = calls.get(item.toolUseId);
      const tool = collaborationTool(call?.providerToolName ?? call?.toolName);
      if (!call || !tool || item.isError) continue;
      const input = record(call.providerToolInput ?? call.toolInput);
      const output = json(item.content);
      if (tool === 'spawn_agent') {
        const taskName = textValue(output.task_name);
        const id =
          textValue(output.agent_id ?? output.agentId) ?? call.nativeTask?.agentId ??
          (taskName ? targets.get(taskName) : undefined);
        if (!id || id === rootId || id === senderId) continue;
        indexCodexAgentPath(targets, taskName, id);
        const launchState = record(output.agentsStates)[id];
        this.upsert(
          id,
          {
            parentAgentId: senderId === rootId ? undefined : senderId,
            parentToolUseId: call.toolUseId,
            agentPath: taskName ?? textValue(record(call.toolInput).agent_path),
            prompt: readableText(input.message ?? input.prompt),
            agentType:
              textValue(input.agent_type) ??
              textValue(input.task_name) ??
              textValue(input.subagent_type) ??
              'agent',
            displayName: textValue(output.nickname ?? output.agent_nickname),
            model: call.nativeTask?.model ?? textValue(input.model),
            reasoningEffort: textValue(record(call.toolInput).reasoning_effort ?? input.reasoning_effort),
            executionStatus: executionStatus(record(launchState).status ?? launchState) ?? 'pending',
            startedAt: call.timestamp,
          },
          item.timestamp,
        );
      } else {
        const states = record(output.status ?? output.agentsStates);
        for (const [target, rawStatus] of Object.entries(states)) {
          const id = targets.get(target) ?? target;
          if (!this.agents.has(id)) continue;
          const state = record(rawStatus);
          const status = executionStatus(state.status ?? rawStatus);
          const message = textValue(
            state.message ?? state.completed ?? state.errored,
          );
          this.upsert(
            id,
            {
              ...(status ? { executionStatus: status } : {}),
              ...(message ? { lastAssistantMessage: message } : {}),
            },
            item.timestamp,
          );
        }
        const target = textValue(input.id ?? input.agent_id ?? input.target);
        const id = target ? (targets.get(target) ?? target) : undefined;
        if (id && this.agents.has(id)) {
          const status =
            tool === 'close_agent'
              ? 'closed'
              : tool === 'interrupt_agent'
                ? 'interrupted'
                : ['send_input', 'followup_task', 'resume_agent'].includes(tool)
                  ? 'running'
                  : undefined;
          if (status)
            this.upsert(id, { executionStatus: status }, item.timestamp);
        }
        if (Array.isArray(output.agents)) {
          for (const value of output.agents) {
            const state = record(value);
            const target = textValue(
              state.agent_id ?? state.id ?? state.task_name ?? state.agent_name,
            );
            const id = target ? (targets.get(target) ?? target) : undefined;
            if (!id || !this.agents.has(id)) continue;
            const status = executionStatus(state.status ?? state.agent_status);
            this.upsert(
              id,
              {
                ...(status ? { executionStatus: status } : {}),
                ...(textValue(state.nickname)
                  ? { displayName: textValue(state.nickname) }
                  : {}),
              },
              item.timestamp,
            );
          }
        }
      }
    }
  }
}

export function delegatedTaskNames(history: ClaudeTranscriptItem[]): string[] {
  const spawnIds = new Set(
    history
      .filter(
        (item) =>
          item.kind === 'tool_use' && !item.nativeTask?.agentId &&
          collaborationTool(item.providerToolName ?? item.toolName) ===
            'spawn_agent',
      )
      .map((item) => item.toolUseId),
  );
  return history.flatMap((item) => {
    if (
      item.kind !== 'tool_result' ||
      item.isError ||
      !spawnIds.has(item.toolUseId)
    )
      return [];
    const name = textValue(json(item.content).task_name);
    return name ? [name] : [];
  });
}
