import type { ClaudeTranscriptItem } from './claude-runtime.types.js';
import { asRecord } from '../agent-runtime/agent-tool-normalization.js';

const handback = '[Subagent hand-back]';

/** Unwrap Claude's report frame while preserving the report's Markdown. */
export function claudeHandbackBody(text: string): string | undefined {
  if (!text.startsWith(handback)) return;
  const frame = /^\[Subagent hand-back\] [^\r\n]* The report follows:\r?\n(?=  )/.exec(text);
  return frame ? text.slice(frame[0].length).replace(/^  /gm, '').trimEnd() :
    text.slice(handback.length).trim();
}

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
  const peerRoute = peer.kind === 'peer' && typeof peer.from === 'string' ? peer.from.trim() : '';
  const author = peerName || from || peerRoute;
  const body = (envelope?.[2] ?? (peer.kind === 'peer' ? (typeof peer.body === 'string' ? peer.body : text) : '')).trim();
  if (!author || (!body && peer.kind !== 'peer')) return;
  const report = claudeHandbackBody(body);
  const content = report ?? body;
  return {
    sender: author.slice(0, 240),
    senderId: (typeof peer.senderTaskId === 'string' && peer.senderTaskId.trim()) || from || peerRoute || peerName || undefined,
    messageType: report === undefined ? 'message' : 'result',
    body: content || undefined,
    bodyUnavailable: !content,
  };
}
