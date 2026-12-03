import {
  SESSION_CHAT_FULL_TIMELINE_BYTES, SESSION_CHAT_FULL_TIMELINE_SLOTS,
  type BackendResult, type SessionChatItem, type SessionChatPage,
} from '@elevenex/shared';
import { startsChatTurn } from './session-chat-turn-boundary';

const WINDOW_RECORD_LIMIT = 320;
export const CHAT_TURN_TOO_LARGE = 'This turn is too large to load at once. Scroll up to read earlier messages.';

function promptIndexBefore(items: readonly SessionChatItem[], end: number): number {
  for (let index = end - 1; index >= 0; index--)
    if (startsChatTurn(items[index]!)) return index;
  return -1;
}

export function promptBefore(items: readonly SessionChatItem[], end: number): SessionChatItem | undefined {
  return items[promptIndexBefore(items, end)];
}

/** Older pages fill a turn backwards. Keep the latest snapshot's state and
 * replay cursor so updates that arrive during hydration still apply in order. */
export async function completeChatTail(
  tail: SessionChatPage,
  readBefore: (cursor: string) => Promise<BackendResult<SessionChatPage> | undefined>,
): Promise<{ page: SessionChatPage; error?: string } | 'rewritten' | undefined> {
  const pages: (readonly SessionChatItem[])[] = [tail.items];
  const visited = new Set<string>();
  const encoder = new TextEncoder();
  let bytes = encoder.encode(JSON.stringify(tail.items)).length;
  let count = tail.items.length;
  let before = tail.before;
  const expectedPrompt = tail.leadingPrompt?.id;
  const invalid = { page: tail, error: 'The start of this turn could not be loaded. Refresh to try again.' };
  while (before) {
    if (visited.has(before)) return invalid;
    visited.add(before);
    const result = await readBefore(before);
    if (!result) return;
    if (!result.ok) return invalid;
    const page = result.value;
    if (page.state.historyRewrite !== tail.state.historyRewrite) return 'rewritten';
    if (!page.items.length || page.items.some(item => item.id === before)) return invalid;
    const prompt = promptIndexBefore(page.items, page.items.length);
    if (prompt >= 0 && expectedPrompt && page.items[prompt]?.id !== expectedPrompt) return invalid;
    const prefix = prompt >= 0 ? page.items.slice(prompt) : page.items;
    bytes += encoder.encode(JSON.stringify(prefix)).length;
    count += prefix.length;
    if (count > SESSION_CHAT_FULL_TIMELINE_SLOTS || bytes > SESSION_CHAT_FULL_TIMELINE_BYTES)
      return { page: tail, error: CHAT_TURN_TOO_LARGE };
    pages.push(prefix);
    if (prompt >= 0 || (!page.before && !expectedPrompt)) {
      return { page: {
        ...tail,
        items: pages.reverse().flat(),
        before: prompt > 0 ? prefix[0]!.id : page.before,
        leadingPrompt: null,
      } };
    }
    before = page.before;
  }
  return invalid;
}

/** A compact turn is atomic for cursors. Its reply blocks still count toward
 * the display window. At the live edge, keep the full raw turn at the cut so
 * incremental output does not push its earlier messages out of view. */
export function retainChatWindow(
  items: readonly SessionChatItem[], keepOlder: boolean, keepWholeTurns = false,
): readonly SessionChatItem[] {
  let records = 0;
  let count = 0;
  for (; count < items.length; count++) {
    const item = items[keepOlder ? count : items.length - count - 1]!;
    records += 1 + (item.completedTurn?.reply.length ?? 0);
    if (records > WINDOW_RECORD_LIMIT) break;
  }
  if (keepWholeTurns && count < items.length) {
    const prompt = promptIndexBefore(items, items.length - count + 1);
    if (prompt >= 0 && items.length - prompt <= SESSION_CHAT_FULL_TIMELINE_SLOTS)
      count = items.length - prompt;
  }
  return keepOlder ? items.slice(0, count) : items.slice(items.length - count);
}

/** Compact the discarded edge into bounded turn context. Hidden work must not
 * evict an on-screen prompt/reply merely because it occupies many raw records.
 * These records never become cursors; following pages still fill the raw gap. */
export function chatTailContext(discarded: readonly SessionChatItem[]): readonly SessionChatItem[] {
  const turns: SessionChatItem[][] = [];
  for (const item of discarded) {
    if (startsChatTurn(item) || !turns.length) turns.push([]);
    turns.at(-1)!.push(item);
  }
  const context: SessionChatItem[] = [];
  let characters = 0;
  for (const turn of turns.slice(0, 16)) {
    let end = turn.length;
    while (end > 0 && turn[end - 1]?.kind !== 'assistant') end--;
    let start = end;
    while (start > 0 && turn[start - 1]?.kind === 'assistant') start--;
    const outcome = turn.filter(item => item.changes).at(-1);
    const media = turn.filter(item => item.kind === 'tool_result' && item.media?.some(media => media.inline));
    const retained = new Set([
      ...(turn[0] && startsChatTurn(turn[0]) ? [turn[0]] : []),
      // Preserve the source boundary: without it a progress message at the
      // raw edge would merge into the retained answer and change its DOM key.
      ...(start > 0 ? [turn[start - 1]!] : []),
      ...turn.slice(start, end), ...media.slice(-8), ...(outcome ? [outcome] : []),
    ]);
    const records = turn.filter(item => retained.has(item));
    const size = records.reduce((total, item) => total + item.text.length + item.input.length +
      (item.completedTurn?.reply.reduce((sum, row) => sum + row.text.length + row.input.length, 0) ?? 0), 0);
    // Keep whole nearest turns. The farther tail stays reachable through next,
    // without an unbounded transcript cache or attaching replies to wrong users.
    if (context.length + records.length > 80 || characters + size > 256000) break;
    context.push(...records);
    characters += size;
  }
  return context;
}
