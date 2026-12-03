import { startsSessionTurn, type SessionChatItem } from '@elevenex/shared';

/**
 * Turns follow requested work. An agent message continues the current turn;
 * an older engine can still save one as its own compact turn.
 */
export function startsChatTurn(item: Pick<SessionChatItem, 'kind' | 'sender' | 'completedTurn'>): boolean {
  return startsSessionTurn(item) || (item.kind === 'user' && !!item.completedTurn);
}

/** An agent message delivered into work in progress. */
export function isAgentMessage(item: Pick<SessionChatItem, 'kind' | 'sender' | 'completedTurn'>): boolean {
  return item.kind === 'user' && !startsChatTurn(item);
}

export function lastTurnPromptId(items: readonly SessionChatItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index--)
    if (startsChatTurn(items[index]!)) return items[index]!.id;
  return null;
}
