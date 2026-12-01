import type { ClaudeSubagentState, ClaudeTranscriptItem } from '../claude-runtime/claude-runtime.types.js';
import { collaborationTool, readableText, record, textValue } from './codex-subagents.js';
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

/** Project verified child identities onto saved calls without rewriting provider evidence. */
export function linkCodexAgentHistory(history: ClaudeTranscriptItem[], agents: Iterable<ClaudeSubagentState>) {
  const children = [...agents];
  if (!children.length) return history;
  const paths = codexAgentPaths(children);
  const launches = new Map(children.map(child => [child.parentToolUseId, child]));
  const aliases = new Map(paths);
  for (const [path, id] of paths) {
    const short = path.split('/').at(-1);
    if (short && short !== path) aliases.set(short, aliases.has(short) && aliases.get(short) !== id ? undefined : id);
  }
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
              .map((block) => textValue(record(block).text) ?? '')
              .filter(Boolean)
              .join('\n\n')
          : raw.text,
    ) ?? '';
  const envelope = content
    .trim()
    .match(
      /^Message Type: (MESSAGE|FINAL_ANSWER)\s*\r?\nTask name: ([^\r\n]+)\s*\r?\nSender: ([^\r\n]+)\s*\r?\nPayload:?\s*(?:\r?\n([\s\S]*))?$/,
    );
  const sender = textValue(raw.author) ?? envelope?.[3]?.trim();
  if (!sender) return null;
  const recipient = textValue(raw.recipient) ?? envelope?.[2]?.trim();
  const messageType = envelope?.[1] === 'FINAL_ANSWER' || raw.messageType === 'result' || raw.message_type === 'result' ? 'result' : 'message';
  const senderId = textValue(raw.senderThreadId ?? raw.sender_thread_id ?? raw.authorThreadId ?? raw.author_thread_id) ??
    (/^[a-f0-9-]{36}$/i.test(sender) ? sender : undefined);
  const body = readableText(envelope ? envelope[4]?.trim() : content.trim());
  const action = messageType === 'result' ? 'a final response' : 'a message';
  const notice = transcriptNotice('agent', 'Received ' + action + ' from ' + sender);
  return {
    ...notice,
    content: notice.content + '\n\n' + (body ?? 'The message body is unavailable in the saved transcript.'),
    agentMessage: {
      sender,
      senderId,
      recipient,
      messageType,
      body,
      bodyUnavailable: !body,
    },
  };
}
