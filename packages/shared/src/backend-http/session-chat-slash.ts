import {
  isSessionChatSlashToken,
  SESSION_CHAT_SLASH_DESCRIPTION_LIMIT,
  SESSION_CHAT_SLASH_LIMIT,
  type SessionChatSlashReply,
} from '../session-chat-slash';
import { chatObject, invalid } from './session-chat-values';

export function parseChatSlashReply(value: unknown, target: Omit<SessionChatSlashReply, 'items'>): SessionChatSlashReply {
  const raw = chatObject(value);
  const items = raw['items'];
  if (raw['taskId'] !== target.taskId || raw['sessionId'] !== target.sessionId ||
      raw['provider'] !== target.provider || !Array.isArray(items) || items.length > SESSION_CHAT_SLASH_LIMIT)
    throw invalid();
  const seen = new Set<string>();
  return { ...target, items: items.map(value => {
    const item = chatObject(value);
    const { label, token, kind, description } = item;
    if (!isSessionChatSlashToken(label) || !label.startsWith('/') || seen.has(label) ||
        !isSessionChatSlashToken(token) || (kind !== 'skill' && kind !== 'command') ||
        typeof description !== 'string' || description.length > SESSION_CHAT_SLASH_DESCRIPTION_LIMIT)
      throw invalid();
    seen.add(label);
    return { label, token, kind, description };
  }) };
}
