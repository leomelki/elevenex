import { startsSessionTurn, type SessionChatItem } from '@elevenex/shared';

/**
 * The provider's new-turn marker follows the prompt. Compact turns from
 * older engines can also carry their own boundary.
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
