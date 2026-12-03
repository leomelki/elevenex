import type {
  SessionAgentOperation, SessionAgentOperationResult, SessionAgentReference, SessionAgentSelection,
  SessionAgentStatus, SessionAgentTurnEntry,
  SessionChatChangedFile,
} from '@elevenex/shared';
import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';
import { chatItemFailed, record } from './desktop-chat-tool-outcome.js';

const tools: Readonly<Record<string, SessionAgentOperation['type']>> = {
  create_session: 'launch',
  prompt_session: 'message',
  send_session_message: 'message',
  await_session_event: 'wait',
  interrupt_session: 'stop',
  cancel_session_delegation: 'stop',
  session_status: 'read',
  read_session: 'read',
  read_session_range: 'read',
  grep_session: 'search',
  list_agent_harnesses: 'catalog',
};

function decode(value: unknown): unknown {
  // The tool's structured result is preferred. Claude may keep only its text mirror.
  if (typeof value !== 'string' || value.length > 512_000 || !/^\s*[{[]/.test(value)) return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}
function line(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' ? value.trimStart().slice(0, limit * 2).replace(/\s+/g, ' ').slice(0, limit).trimEnd() || undefined : undefined;
}
function id(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function selection(source: Record<string, unknown>): SessionAgentSelection | undefined {
  const provider = line(source.provider, 80);
  return provider ? { provider, model: line(source.model, 160), effort: line(source.effort ?? source.reasoningEffort, 80) } : undefined;
}
function reference(data: Record<string, unknown>, fallback?: number): SessionAgentReference | undefined {
  const src = record(data.session);
  const sessionId = id(src.sessionId ?? data.sessionId) ?? fallback;
  return sessionId ? {
    sessionId, taskId: id(src.taskId ?? data.taskId), title: line(src.title ?? data.name, 300),
    selection: selection(Object.keys(src).length ? record(src.selection) : data),
  } : undefined;
}

/** State changes for a verified native agent, separate from a new launch. */
const nativeControls: Readonly<Record<string, 'message' | 'stop'>> = {
  sendmessage: 'message',
  sendinput: 'message',
  resumeagent: 'message',
  followuptask: 'message',
  closeagent: 'stop',
  interruptagent: 'stop',
  taskstop: 'stop',
};
function nativeTarget(input: Record<string, unknown>): string | undefined {
  const receivers: unknown = input.receiverThreadIds;
  // App-server items carry the tool call's own id alongside the receiver.
  const target = Array.isArray(receivers) && receivers.length
    ? receivers.length === 1 ? receivers[0] : undefined
    : input.id ?? input.agent_id ?? input.agentId ?? input.target;
  const agent = line(target, 256);
  return agent && /^[\w-]{1,256}$/.test(agent) ? agent : undefined;
}
function itemsText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return;
  return value.slice(0, 8).flatMap(item => {
    const text = record(item).text;
    return typeof text === 'string' ? [text] : [];
  }).join(' ') || undefined;
}
/** Live Codex calls name the spawned thread before any receipt arrives. */
function spawnedAgent(call: AgentTranscriptItem): string | undefined {
  const receivers: unknown = record(decode(call.providerToolInput ?? call.toolInput)).receiverThreadIds;
  return Array.isArray(receivers) && receivers.length === 1 ? nativeTarget({ id: receivers[0] }) : undefined;
}

function operation(call: AgentTranscriptItem, receipt?: AgentTranscriptItem): SessionAgentOperation | undefined {
  const name = call.providerToolName ?? call.toolName ?? '';
  const prefix = /^(?:mcp__elevenex__|elevenex_)(.+)$/.exec(name);
  if (!prefix && call.toolKind !== 'mcp' && call.toolKind !== 'task_agent' && call.toolKind !== 'agent_collaboration') return;
  const input = record(decode(call.toolInput ?? call.providerToolInput));
  const nativeName = name.split('.').at(-1);
  const nativeTask = call.nativeTask ?? receipt?.nativeTask;
  const collaboration = call.toolKind === 'agent_collaboration' ? nativeName?.toLowerCase().replace(/[_-]/g, '') : undefined;
  // Codex addresses one existing agent by thread ID; these change its state rather than starting work.
  if (collaboration && Object.hasOwn(nativeControls, collaboration)) {
    const agent = nativeTarget(input);
    const type = nativeControls[collaboration];
    return agent ? {
      type, agents: [agent],
      ...(type === 'message' ? { message: line(input.message ?? input.prompt ?? itemsText(input.items), 400) } : {}),
    } : undefined;
  }
  if (call.toolKind === 'agent_collaboration' && (nativeName === 'wait' || nativeName === 'wait_agent' || nativeName === 'waitAgent')) {
    const ids: unknown = input.receiverThreadIds ?? input.ids ?? input.targets;
    return { type: 'native-wait', agents: [...new Set((Array.isArray(ids) ? ids.slice(0, 16) : []).flatMap(
      value => line(value, 256) ?? [],
    ))] };
  }
  if (call.toolKind === 'task_agent' || (call.toolKind === 'agent_collaboration' && (nativeName === 'spawn_agent' || nativeName === 'spawnAgent')))
    return {
      type: 'native',
      title: line(input.description ?? input.task_name ?? input.name ?? input.prompt, 300),
      message: line(input.subagent_type ?? input.agent_type ?? input.agent, 80),
      ...(nativeTask || collaboration ? { identity: {
        provider: nativeTask?.provider ?? 'codex',
        model: line(receipt?.nativeTask?.model ?? nativeTask?.model ?? input.model, 160),
        effort: line(input.reasoningEffort ?? input.reasoning_effort ?? input.effort, 80),
      } } : {}),
    };

  const tool = prefix?.[1] ?? (input.server === 'elevenex' ? (line(input.tool, 80) ?? name) : undefined);
  if (!tool || !Object.hasOwn(tools, tool)) return;
  const type = tools[tool];
  const args = record(input.arguments ?? input);
  const targets: readonly unknown[] = Array.isArray(args.sessionIds) ? args.sessionIds.slice(0, 16) : [args.sessionId ?? args.to];
  const sessions = [...new Set(targets.flatMap(value => id(value) ?? []))];
  return {
    type,
    ...(sessions.length ? { sessions } : {}),
    ...(type === 'launch' ? {
      title: line(args.name ?? (typeof args.prompt === 'string' ? args.prompt.split(/\r?\n/, 1)[0] : undefined), 300),
      requestId: line(args.requestId, 128),
      identity: selection(args),
    } : {}),
    ...(type === 'message' ? { message: line(args.prompt ?? args.message, 400), requestId: line(args.requestId, 128) } : {}),
  };
}

function envelopeFrom(value: unknown, depth: number): Record<string, unknown> | undefined {
  const decoded = decode(value);
  const raw = record(decoded);
  const structured = record(raw.structuredContent ?? raw.structured_content ?? raw.details);
  if (structured.data || structured.error) return structured;
  if (raw.data || raw.error) return raw;
  if (!depth) return;
  const content = Array.isArray(decoded) ? decoded : Array.isArray(raw.content) ? raw.content : [];
  for (const block of content.slice(0, 4)) {
    const payload = envelopeFrom(record(block).text, depth - 1);
    if (payload) return payload;
  }
}
function envelope(result: AgentTranscriptItem): Record<string, unknown> {
  return envelopeFrom(result.providerToolResult, 2) ?? envelopeFrom(result.content, 2) ?? {};
}
function status(value: unknown): SessionAgentStatus | undefined {
  switch (value) {
    case 'requires_action':
    case 'waiting': return 'waiting';
    case 'queued':
    case 'not_started':
    case 'acceptance_pending':
    case 'created': return 'pending';
    case 'pending':
    case 'pending_init':
    case 'pendingInit': return 'pending';
    case 'accepted':
    case 'active':
    case 'running': return 'running';
    case 'inProgress': return 'running';
    case 'errored':
    case 'systemError':
    case 'failed':
    case 'error': return 'error';
    case 'paused':
    case 'completed':
    case 'stopped': return value;
    case 'interrupted':
    case 'shutdown': return 'stopped';
    case 'notFound':
    case 'not_found':
    case 'archived': return 'unavailable';
  }
}

/** `dispatchOnly`: the receipt acknowledges a background launch and cannot report the worker's outcome. */
function resultFor(op: SessionAgentOperation, row: AgentTranscriptItem, includeReply: boolean, dispatchOnly = false): SessionAgentOperationResult {
  const nativeControl = !op.sessions && !!op.agents?.length && (op.type === 'message' || op.type === 'stop');
  if (op.type === 'native' || op.type === 'native-wait' || nativeControl) {
    if (row.nativeTask) return {
      agentId: row.nativeTask.agentId,
      status: row.isError ? 'error' : row.nativeTask.status,
      detail: line(row.nativeTask.detail, 360),
    };
    const native = { ...record(decode(row.content)), ...record(row.providerToolResult) };
    const states = record(native.agentsStates ?? native.status);
    const agents = Object.entries(states).slice(0, 16).flatMap(([agentId, value]) => {
      const state = record(value);
      const stateStatus = state.status ?? value;
      const phase = typeof stateStatus === 'string' ? stateStatus :
        state.status === undefined && state.completed !== undefined ? 'completed' :
          state.status === undefined && state.errored !== undefined ? 'errored' : Object.keys(record(stateStatus))[0];
      const outcome = phase === 'idle' ? 'completed' : status(phase);
      const outcomeDetail = record(record(stateStatus)[String(phase)]);
      return agentId.length > 0 && agentId.length <= 256 && outcome ? [{ agentId, status: outcome,
        detail: line(state.message ?? outcomeDetail.message ?? state.completed ?? state.errored, 360) }] : [];
    });
    if (op.type === 'native-wait') return { ...(agents.length ? { agents } : {}) };
    if (nativeControl) {
      const agentId = op.agents?.[0];
      const observed = agents.find(agent => agent.agentId === agentId);
      const failed = row.isError === true;
      return {
        agentId,
        status: failed ? 'error' : observed?.status ?? (op.type === 'stop' ? 'stopped' : undefined),
        ...(op.type === 'message' && !failed ? { delivery: 'accepted' as const } : {}),
        detail: failed ? line(row.content, 360) : observed?.detail,
        ...(agents.length ? { agents } : {}),
      };
    }
    const text = typeof row.content === 'string' ? row.content : '';
    // A spawn receipt that only reports one agent's state names that agent.
    const agentId = line(native.agentId ?? native.agent_id ?? /\bagentId:\s*([\w-]+)/.exec(text)?.[1], 256) ??
      (agents.length === 1 ? agents[0].agentId : undefined);
    const async = dispatchOnly || native.isAsync === true || native.status === 'async_launched' || /async agent launched|agent is working in the background/i.test(text);
    const spawned = typeof native.agent_id === 'string' || (op.identity?.provider === 'codex' && typeof native.task_name === 'string');
    const observed = agents.find(agent => agent.agentId === agentId);
    return {
      agentId,
      status: row.isError ? 'error' : observed?.status ?? (async || spawned ? 'running' : 'completed'),
      detail: observed?.detail ?? (async || spawned ? undefined : line(text.replace(/<usage>[\s\S]*$/i, '').replace(/\bagentId:[^\n]*$/im, ''), 360)),
    };
  }
  const payload = envelope(row);
  const data = record(payload.data), error = record(payload.error);
  const observed = op.type === 'launch' ? record(data.result) : data;
  const event = line(observed.event, 80);
  const reply = record(observed.reply);
  const replyId = line(reply.id, 1000);
  const replyText = typeof reply.text === 'string' ? reply.text.trim() : '';
  const changes = record(reply.changes);
  const files = (Array.isArray(changes.files) ? changes.files.slice(0, 3) : []).flatMap((value): SessionChatChangedFile[] => {
    const file = record(value);
    const path = typeof file.path === 'string' && file.path.length <= 1000 ? file.path : '';
    const stat = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
    return path ? [{ path, add: stat(file.add), del: stat(file.del), status: file.status === 'A' || file.status === 'D' ? file.status : 'M' }] : [];
  });
  const session = reference(data, id(record(error.details).sessionId) ?? (op.sessions?.length === 1 ? op.sessions[0] : undefined));
  const deliveryStatus = data.promptStatus ?? data.status;
  const outcomeStatus = (op.type === 'launch' ? status(observed.status) : undefined) ?? status(deliveryStatus);
  const returnedTurns = data.returnedTurns ?? data.newTurns;
  const matches = Array.isArray(data.matches) ? data.matches.length : undefined;
  const catalog = Array.isArray(data.harnesses) ? data.harnesses.length : Array.isArray(data.models) ? data.models.length : undefined;
  const detail = line(error.message ?? (row.isError ? row.content : undefined), 360) ??
    (op.type === 'launch' && deliveryStatus === 'created' ? 'Ready for an assignment' :
      op.type === 'read' && typeof returnedTurns === 'number' ? returnedTurns + (returnedTurns === 1 ? ' turn' : ' turns') :
      op.type === 'read' && typeof data.runtimeState === 'string' ? line(data.runtimeState.replace(/_/g, ' '), 80) :
      op.type === 'search' && matches !== undefined ? matches + (matches === 1 ? ' match' : ' matches') :
      op.type === 'catalog' && catalog !== undefined ? catalog + (Array.isArray(data.models) ? ' models' : ' harnesses') : undefined);
  return {
    session, event, messageId: typeof data.messageId === 'string' && /^[a-f0-9-]{36}$/.test(data.messageId) ? data.messageId : undefined,
    ...(op.type === 'wait' ? { assignmentId: id(data.assignmentId) } : {}),
    status: row.isError || Object.keys(error).length ? 'error' : op.type === 'stop' && (data.interrupted === true || id(data.cancelled)) ? 'stopped'
      : outcomeStatus ?? (op.type === 'launch' && session ? 'pending' : undefined),
    ...(deliveryStatus === 'acceptance_pending' ? { delivery: 'unconfirmed' as const } :
      deliveryStatus === 'queued' || data.queued === true || data.disposition === 'queued' ? { delivery: 'queued' as const } :
      data.accepted === true || data.deliveryState === 'accepted' ? { delivery: 'accepted' as const } : {}),
    detail: detail ?? (replyText && !includeReply ? line(replyText, 360) : undefined),
    ...((op.type === 'wait' || op.type === 'launch') && includeReply && session && replyId && replyText ? {
      reply: {
        id: replyId, text: replyText.slice(0, 8000), truncated: reply.truncated === true || replyText.length > 8000,
        ...(files.length ? { changes: { files: [...new Map(files.map(file => [file.path, file])).values()],
          total: Math.max(files.length, id(changes.total) ?? 0), ...(changes.shared === true ? { shared: true as const } : {}) } } : {}),
      },
    } : {}),
  };
}

/** The call owns the lifecycle. The returned Markdown stays on its receipt in source order. */
export function chatAgentEntry(raw: AgentTranscriptItem, peer?: AgentTranscriptItem): SessionAgentTurnEntry | undefined {
  if (raw.kind === 'system' && raw.nativeTask?.status && Date.parse(raw.timestamp) >= 0) {
    const { agentId, status } = raw.nativeTask;
    // A handback carries the agent's own result; prefer it over a generic status detail.
    const message = raw.agentMessage;
    const handback = message?.messageType === 'result' && !message.bodyUnavailable ? message.body : undefined;
    return { id: raw.id, at: raw.timestamp, endedAt: raw.timestamp,
      operation: { type: 'native-wait', agents: [agentId] },
      result: { agents: [{ agentId, status, detail: line(handback ?? raw.nativeTask.detail, 360) }] },
    };
  }
  // A native agent's own result arriving as a message hands the outcome back to its card.
  // Desktop releases accept a row-level agent entry only on system rows, so other kinds stay plain.
  const handback = raw.agentMessage;
  if (raw.kind === 'system' && !raw.nativeTask && handback?.messageType === 'result' && handback.senderId && Date.parse(raw.timestamp) >= 0) {
    const agentId = nativeTarget({ id: handback.senderId });
    return agentId ? { id: raw.id, at: raw.timestamp, endedAt: raw.timestamp,
      operation: { type: 'native-wait', agents: [agentId] },
      result: { agents: [{ agentId, status: handback.resultStatus ?? 'completed', detail: handback.bodyUnavailable ? undefined : line(handback.body, 360) }] },
    } : undefined;
  }
  const call = raw.kind === 'tool_use' ? raw : raw.kind === 'tool_result' ? peer : undefined;
  if (!call || call.kind !== 'tool_use' || !call.id || call.id.length > 1000 ||
      !Number.isFinite(Date.parse(call.timestamp))) return;
  const result = raw.kind === 'tool_result' ? raw : peer;
  const op = operation(call, result);
  if (!op) return;
  const spawned = op.type === 'native' ? call.nativeTask?.agentId ?? spawnedAgent(call) : undefined;
  // Antigravity launch receipts confirm dispatch only; its worker outcome arrives separately.
  const received = result ? resultFor(op, result, raw.kind === 'tool_result', op.type === 'native' && call.nativeTask?.provider === 'antigravity') : undefined;
  const outcome: SessionAgentOperationResult | undefined = received ? (spawned && !received.agentId ? { ...received, agentId: spawned } : received)
    : spawned ? { agentId: spawned, status: 'running' as const } : undefined;
  const failed = chatItemFailed(call) || (result && (chatItemFailed(result) || outcome?.status === 'error'));
  // A Codex follow-up starts another turn in the child. An ordinary message
  // only acknowledges delivery and leaves the worker's lifecycle untouched.
  const resumed = call.toolKind === 'agent_collaboration' &&
    /(?:^|\.)(?:followup_task|followupTask)$/.test(call.providerToolName ?? call.toolName ?? '') &&
    outcome?.delivery === 'accepted' && !outcome.status && !failed;
  return {
    id: call.id, toolId: call.toolUseId && call.toolUseId.length <= 1000 ? call.toolUseId : undefined, at: call.timestamp,
    operation: op.type === 'native-wait' && !op.agents?.length && outcome?.agents?.length
      ? { ...op, agents: outcome.agents.map(agent => agent.agentId) } : op,
    ...(result ? { endedAt: Number.isFinite(Date.parse(result.timestamp)) ? result.timestamp : call.timestamp } : {}),
    ...(outcome ? { result: resumed ? { ...outcome, status: 'running' as const } : outcome } : {}),
    ...(failed ? { failed: true as const } : {}),
  };
}
