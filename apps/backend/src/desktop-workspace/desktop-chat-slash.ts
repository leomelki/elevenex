import {
  isSessionChatSlashToken,
  SESSION_CHAT_SLASH_DESCRIPTION_LIMIT,
  SESSION_CHAT_SLASH_LIMIT,
  type SessionChatSlashItem,
} from '@elevenex/shared';
import type { AgentAutocompleteItem } from '../agent-runtime/agent-runtime.types.js';

export function desktopChatSlashItems(items: AgentAutocompleteItem[]): SessionChatSlashItem[] {
  const commands = new Map<string, SessionChatSlashItem>();
  for (const item of items) {
    if (item.kind !== 'skill' && item.kind !== 'command') continue;
    if (!item.label || !item.insertText) continue;
    const label = item.label.startsWith('/') ? item.label : `/${item.label}`;
    const token = item.insertText.trim();
    if (!isSessionChatSlashToken(label) || !isSessionChatSlashToken(token) || commands.has(label)) continue;
    commands.set(label, {
      label,
      token,
      kind: item.kind,
      description: (item.description ?? '').slice(0, SESSION_CHAT_SLASH_DESCRIPTION_LIMIT),
    });
    if (commands.size === SESSION_CHAT_SLASH_LIMIT) break;
  }
  return [...commands.values()];
}
