import type { ClaudeTranscriptItem } from './claude-runtime.types.js';
import { asRecord } from '../agent-runtime/agent-tool-normalization.js';

/** Match a whole provider envelope so quoted examples remain human prompts. */
export function claudeAgentMessage(text: string, origin?: unknown): ClaudeTranscriptItem['agentMessage'] {
  const peer = asRecord(origin);
  const envelope = text
    .trimEnd()
    .match(
      /^(?:[ \t]*\r?\n)*(?:Another Claude session sent a message:\s*\r?\n)?<agent-message\s+([^<>]+)>([\s\S]*)<\/agent-message>$/,
    );
  const sender = envelope?.[1].match(
    /(?:^|\s)from=(?:"([^"<>]+)"|'([^'<>]+)')(?=\s|$)/,
  );
  const from = (sender?.[1] ?? sender?.[2])?.trim();
  const peerName = peer.kind === 'peer' && typeof peer.name === 'string' ? peer.name.trim() : '';
  const author = peerName || from || (peer.kind === 'peer' && typeof peer.from === 'string' ? peer.from.trim() : '');
  const body = (envelope?.[2] ?? (peer.kind === 'peer' ? (typeof peer.body === 'string' ? peer.body : text) : '')).trim();
  if (!author || (!body && peer.kind !== 'peer')) return;
  return {
    sender: author.slice(0, 240),
    senderId: typeof peer.senderTaskId === 'string' ? peer.senderTaskId : from,
    messageType: body.startsWith('[Subagent hand-back]') ? 'result' : 'message',
    body: body || undefined,
    bodyUnavailable: !body,
  };
}
