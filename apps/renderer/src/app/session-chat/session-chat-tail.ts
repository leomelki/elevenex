import {
  SESSION_CHAT_FULL_TIMELINE_BYTES, SESSION_CHAT_FULL_TIMELINE_SLOTS,
  SESSION_CHAT_OPENING_BYTES, SESSION_CHAT_OPENING_RECORDS, SESSION_CHAT_OPENING_TURNS,
  type BackendResult, type SessionChatItem, type SessionChatPage, type SessionChatState,
} from '@elevenex/shared';
import { startsChatTurn } from './session-chat-turn-boundary';

const WINDOW_RECORD_LIMIT = 320;

/** Size immutable IPC records once, including reply blocks nested in a summary.
 * The same budget bounds eager paging, live retention and workspace snapshots. */
export class ChatOpeningWindow {
  private readonly bytes = new WeakMap<SessionChatItem | SessionChatState, number>();
  private readonly encoder = new TextEncoder();

  byteLength(value: SessionChatItem | SessionChatState): number {
    let bytes = this.bytes.get(value);
    if (bytes === undefined) {
      bytes = this.encoder.encode(JSON.stringify(value)).byteLength;
      this.bytes.set(value, bytes);
    }
    return bytes;
  }

  suffixLength(items: readonly SessionChatItem[]): number {
    let records = 0, turns = 0, bytes = 2;
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      records += 1 + (item.completedTurn?.reply.length ?? 0);
      if (startsChatTurn(item)) turns++;
      bytes += this.byteLength(item) + Number(index < items.length - 1);
      if (records > SESSION_CHAT_OPENING_RECORDS || turns > SESSION_CHAT_OPENING_TURNS || bytes > SESSION_CHAT_OPENING_BYTES)
        return items.length - index - 1;
    }
    return items.length;
  }
}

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
  keepEarlier = false,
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
      // The page containing the sought prompt often contains the entire older
      // conversation as well. Preserve its actual cursor and leading context.
      const earlier = keepEarlier && prompt > 0 ? page.items.slice(0, prompt) : [];
      const keepPage = earlier.length > 0 && count + earlier.length <= SESSION_CHAT_FULL_TIMELINE_SLOTS &&
        bytes + encoder.encode(JSON.stringify(earlier)).byteLength <= SESSION_CHAT_FULL_TIMELINE_BYTES;
      if (keepPage) pages[pages.length - 1] = page.items;
      return { page: {
        ...tail,
        items: pages.reverse().flat(),
        before: !keepPage && prompt > 0 ? prefix[0]!.id : page.before,
        leadingPrompt: keepPage ? page.leadingPrompt : null,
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
  opening?: ChatOpeningWindow,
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
  if (opening && !keepOlder && count < items.length) {
    let start = items.length - opening.suffixLength(items);
    // Drop whole older turns as new live records grow beyond the budget.
    if (start > 0) while (start < items.length - count && !startsChatTurn(items[start]!)) start++;
    count = Math.max(count, items.length - start);
  }
  if (count === items.length) return items;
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
