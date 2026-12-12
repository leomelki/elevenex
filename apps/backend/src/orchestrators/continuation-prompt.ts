import type { SessionChatLeadContinuation } from '@elevenex/shared';
import { splitChatMentions } from '../desktop-workspace/desktop-chat-mentions.js';

/** What the lead reads first in its new conversation. The board holds the goal and plan. */
export const NEW_CONVERSATION_TEXT =
  'Continue leading this goal in a new conversation. The plan, tasks, decisions and rules carry over: read lead_board first and reconcile pending updates. The earlier conversation is attached for context; read its transcript export only if you need more detail.';
const NOTE_LABEL = 'Message from the person:';
const HEADER = /^\[Elevenex lead conversation continued from session ([1-9]\d*)\]\r?\n/;

/** The hand-over before session mentions are appended. The header lets chat show a divider instead. */
export function continuationPrompt(fromSessionId: number, note?: string): string {
  const text = note?.trim();
  return [
    `[Elevenex lead conversation continued from session ${fromSessionId}]\n${NEW_CONVERSATION_TEXT}`,
    ...(text ? [`${NOTE_LABEL}\n${text}`] : []),
  ].join('\n\n');
}

/** Recognises a hand-over prompt; only its note is shown to the person. */
export function readContinuation(text: string): SessionChatLeadContinuation | undefined {
  const header = HEADER.exec(text);
  if (!header) return undefined;
  const visible = splitChatMentions(text).text;
  const at = visible.indexOf(`\n\n${NOTE_LABEL}\n`);
  const note = at < 0 ? '' : visible.slice(at + NOTE_LABEL.length + 3).trim().slice(0, 4000);
  return { fromSessionId: Number(header[1]), ...(note ? { note } : {}) };
}
