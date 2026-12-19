import type { ClaudeSubagentState, ClaudeTranscriptItem } from '../claude-runtime/claude-runtime.types.js';
import { collaborationTool, indexCodexAgentPath, readableText, record, textValue } from './codex-subagents.js';
import { transcriptNotice } from '../agent-runtime/transcript-notice.js';

export function codexAssistantPhase(value: unknown): ClaudeTranscriptItem['assistantPhase'] {
  if (value === 'commentary') return 'commentary';
  if (value === 'final_answer') return 'final';
}

/** Older frames name the author by agent path. Match only a unique known child. */
export function codexAgentPaths(agents: Iterable<ClaudeSubagentState>): ReadonlyMap<string, string | undefined> {
  const paths = new Map<string, string | undefined>();
  for (const agent of agents)
    if (agent.agentPath) paths.set(agent.agentPath, paths.has(agent.agentPath) ? undefined : agent.agentId);
  return paths;
}

export function linkCodexMessage(item: ClaudeTranscriptItem, paths: ReadonlyMap<string, string | undefined>): ClaudeTranscriptItem {
  const message = item.agentMessage;
  if (!message || message.senderId) return item;
  const senderId = paths.get(message.sender);
  return senderId ? { ...item, agentMessage: { ...message, senderId } } : item;
}

/** Ordinary assistant items can quote these headers. Only decode provider collaboration items. */
export function isCodexAgentMessage(raw: Record<string, unknown>): boolean {
  return raw.type === 'agent_message' ||
    ((raw.type === 'agentMessage' || raw.type === 'AgentMessage') && !!textValue(raw.author));
}

/** A second provider representation may carry routing while its body is encrypted. */
export function hasReadableCodexAgentMessage(previous: ClaudeTranscriptItem, next: ClaudeTranscriptItem): boolean {
  return !!previous.agentMessage?.body && next.agentMessage?.bodyUnavailable === true &&
    previous.agentMessage.sender === next.agentMessage.sender &&
    previous.agentMessage.messageType === next.agentMessage.messageType;
}

function legacyResult(content: string) {
  const frame = /^<subagent_notification>\s*({[\s\S]*})\s*<\/subagent_notification>$/i.exec(content.trim());
  if (!frame) return;
  try {
    const data = record(JSON.parse(frame[1]));
    const sender = textValue(data.agent_path ?? data.agent_id);
    if (!sender) return;
    const status = record(data.status);
    if (Object.hasOwn(status, 'completed')) return { sender, body: readableText(status.completed) };
    if (Object.hasOwn(status, 'errored')) return { sender, body: readableText(status.errored), resultStatus: 'error' as const };
    if (data.status === 'shutdown' || data.status === 'interrupted') return { sender, resultStatus: 'stopped' as const };
    if (data.status === 'not_found') return { sender, resultStatus: 'unavailable' as const };
  } catch {
    // Unknown formats remain readable message text.
  }
}

function finalResult(body: string | undefined) {
  // Match the provider's error prefix and instruction together so a child's
  // own report can discuss an agent error without changing its outcome.
  const error = body?.match(/^Agent (errored|interrupted by Guardian): ([\s\S]*?)\r?\n\r?\n(?:This agent's turn failed\.|Tell the user this agent stopped after repeated Guardian denials\.)[\s\S]*$/);
  if (error) return { body: error[2], resultStatus: error[1] === 'errored' ? 'error' as const : 'stopped' as const };
  if (body === 'Agent shut down.') return { body, resultStatus: 'stopped' as const };
  if (body === 'Agent was not found.') return { body, resultStatus: 'unavailable' as const };
  return { body };
}

/** Project verified child identities onto saved calls without rewriting provider evidence. */
export function linkCodexAgentHistory(history: ClaudeTranscriptItem[], agents: Iterable<ClaudeSubagentState>) {
  const children = [...agents];
  if (!children.length) return history;
  const paths = codexAgentPaths(children);
  const launches = new Map(children.map(child => [child.parentToolUseId, child]));
  const aliases = new Map<string, string | undefined>();
  for (const child of children) indexCodexAgentPath(aliases, child.agentPath, child.agentId);
  return history.map(item => {
    if (item.agentMessage) return linkCodexMessage(item, paths);
    if (item.kind !== 'tool_use' || !item.toolUseId) return item;
    const tool = collaborationTool(item.providerToolName ?? item.toolName);
    if (!tool) return item;
    const child = launches.get(item.toolUseId);
    if (tool === 'spawn_agent' && child && !item.nativeTask)
      return { ...item, nativeTask: { agentId: child.agentId, provider: 'codex', model: child.model } };
    const input = record(item.toolInput);
    const target = textValue(input.target ?? input.agent_id ?? input.id);
    const id = target && aliases.get(target);
    if (id) return { ...item, toolInput: { ...input, id } };
    if (Array.isArray(input.targets))
      return { ...item, toolInput: { ...input, receiverThreadIds: input.targets.map(value => aliases.get(value) ?? value) } };
    return item;
  });
}

/** Incoming collaboration messages are distinct from the assistant's own agentMessage. */
export function codexAgentMessage(
  raw: Record<string, unknown>,
): Pick<ClaudeTranscriptItem, 'kind' | 'content' | 'notice' | 'agentMessage'> | null {
  const content =
    readableText(
      typeof raw.content === 'string'
        ? raw.content
        : Array.isArray(raw.content)
          ? raw.content
              .map((block) => {
                const part = record(block);
                return part.type === 'encrypted_content' ? '' : readableText(part.text) ?? '';
              })
              .filter(Boolean)
              .join('\n\n')
          : raw.text,
    ) ?? '';
  const envelope = content
    .trim()
    .match(
      /^Message Type:[ \t]*(MESSAGE|FINAL[_ ]ANSWER|NEW[_ ]TASK)[ \t]*\r?\n(?:[ \t]*\r?\n)*Task name:[ \t]*([^\r\n]+)\r?\n(?:[ \t]*\r?\n)*Sender:[ \t]*([^\r\n]+)\r?\n(?:[ \t]*\r?\n)*Payload(?::[ \t]*|[ \t]*(?=\r?\n|$))([\s\S]*)$/,
    );
  const legacy = legacyResult(content);
  const sender = textValue(raw.author)?.trim() ?? textValue(envelope?.[3]?.trim()) ?? legacy?.sender;
  if (!sender) return null;
  const recipient = textValue(raw.recipient)?.trim() ?? textValue(envelope?.[2]?.trim());
  const type = envelope?.[1].replace(' ', '_');
  const messageType = legacy || type === 'FINAL_ANSWER' || raw.messageType === 'result' || raw.message_type === 'result' ? 'result' : 'message';
  const senderId = textValue(raw.senderThreadId ?? raw.sender_thread_id ?? raw.authorThreadId ?? raw.author_thread_id) ??
    (/^[a-f0-9-]{36}$/i.test(sender) ? sender : undefined);
  const text = readableText((envelope?.[4] ?? content).trim());
  const { body, resultStatus } = legacy ?? (type === 'FINAL_ANSWER' ? finalResult(text) : { body: text });
  const action = messageType === 'result' ? 'a final response' : type === 'NEW_TASK' ? 'an assignment' : 'a message';
  const name = sender === '/root' ? 'the parent agent' : senderId === sender ? 'an agent' : sender.split('/').filter(Boolean).at(-1) ?? 'an agent';
  const label = sender === '/root' || name === 'an agent' ? 'Agent' : name;
  const title = resultStatus === 'error' ? label + ' failed' :
    resultStatus === 'stopped' ? label + ' stopped' :
      resultStatus === 'unavailable' ? label + ' unavailable' : 'Received ' + action + ' from ' + name;
  const delivery = resultStatus === 'error' ? 'failed' as const : resultStatus ??
    (messageType === 'result' ? 'completed' as const : type === 'NEW_TASK' ? 'assignment' as const : 'message' as const);
  const notice = transcriptNotice('agent', title, undefined, resultStatus === 'error' ? 'danger' : 'info', {
    delivery, ...(sender === '/root' ? { name: 'Parent agent' } : label !== 'Agent' ? { name: label } : {}),
    ...(!body && !resultStatus ? { withheld: true as const } : {}),
  });
  return {
    ...notice,
    content: notice.content + (body ? '\n\n' + body : resultStatus ? '' : '\n\nThe message body is unavailable.'),
    agentMessage: {
      sender,
      senderId,
      recipient,
      messageType,
      ...(resultStatus ? { resultStatus } : {}),
      body,
      bodyUnavailable: !body,
    },
  };
}
