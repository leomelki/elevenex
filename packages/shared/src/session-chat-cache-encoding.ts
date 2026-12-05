import { startsSessionTurn } from './session-agents';
import type { SessionChatItem, SessionChatPage } from './session-chat';
import { chatCacheAnchor, chatCacheBlockJson, SESSION_CHAT_CACHE_BLOCKS, type SessionChatCacheBlock, type SessionChatReuse } from './session-chat-cache';
import { SESSION_CHAT_OPENING_RECORDS } from './session-chat';

type Digest = (json: string) => string | Promise<string>;

/** Leave fine boundaries at recent prompts (where saved work can collapse)
 * and at the live tip. Even a very long transcript has a small request. */
export async function createChatCacheProof(items: readonly SessionChatItem[], digest: Digest): Promise<string | undefined> {
  if (!items.length || items.length > SESSION_CHAT_OPENING_RECORDS) return;
  const stride = items.length <= SESSION_CHAT_CACHE_BLOCKS ? 1 : Math.ceil(items.length / 24);
  const starts = new Set<number>();
  for (let i = 0; i < items.length; i += stride) starts.add(i);
  let prompts = 0;
  for (let i = items.length - 1; i >= 0 && prompts < 12; i--) {
    if (i >= items.length - 8) starts.add(i);
    const item = items[i]!;
    if (item.completedTurn || startsSessionTurn(item)) { starts.add(i); prompts++; }
  }
  const ordered = [...starts].sort((a, b) => a - b);
  const blocks = await Promise.all(ordered.map(async (from, index) => {
    const end = ordered[index + 1] ?? items.length;
    const first = items[from]!;
    const hash = await digest(chatCacheBlockJson(items.slice(from, end)));
    const tip = from === items.length - 1 && (first.kind === 'assistant' || first.kind === 'thinking') ? '.' + first.text.length : '';
    const source = tip && first.textSource ? '.' + first.textSource.total + '.' + first.textSource.revision : '';
    return (end - from) + '.' + chatCacheAnchor(first.id) + '.' + hash + tip + source;
  }));
  return '1_' + blocks.join('_');
}

/** Encode the already projected authoritative reset. Replay always sees the full
 * projection, even when the opening sends no transcript content at all. */
export async function conditionalChatRows(items: readonly SessionChatItem[], known: readonly SessionChatCacheBlock[] | undefined,
  digest: Digest): Promise<Pick<SessionChatPage, 'items' | 'cacheVersion' | 'reuse'>> {
  const version = { cacheVersion: 1 as const };
  if (!known || !items.length) return { ...version, items };
  const positions = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    const anchor = chatCacheAnchor(item.id);
    positions.set(anchor, positions.has(anchor) ? -1 : index);
  }
  const inspected = new Uint8Array(items.length);
  const checked = await Promise.all(known.map(async (block): Promise<SessionChatReuse | undefined> => {
    const at = positions.get(block.anchor);
    if (at === undefined || at < 0 || at + block.count > items.length) return;
    // A shifted or malformed proof can point several blocks at the same
    // large item. Never hash more than one opening window per request.
    if (inspected.subarray(at, at + block.count).includes(1)) return;
    inspected.fill(1, at, at + block.count);
    const rows = items.slice(at, at + block.count);
    const first = rows[0]!;
    let append: string | undefined;
    const newSource = first.textSource;
    const sourceChanged = newSource && block.textLength !== undefined &&
      (newSource.revision !== block.textSource?.revision || newSource.total !== block.textSource?.total);
    if (block.textLength !== undefined && (first.kind === 'assistant' || first.kind === 'thinking') && first.text.length >= block.textLength) {
      append = first.text.slice(block.textLength);
      rows[0] = { ...first, text: first.text.slice(0, block.textLength),
        ...(sourceChanged ? { textSource: block.textSource, truncated: !!block.textSource } : {}) };
    }
    if (await digest(chatCacheBlockJson(rows)) === block.digest)
      return { at, from: block.from, count: block.count, ...(append ? { append } : {}), ...(sourceChanged ? { textSource: newSource } : {}) };
    return;
  }));
  const matches = checked.filter((entry): entry is SessionChatReuse => !!entry);
  if (!matches.length) return { ...version, items };
  matches.sort((a, b) => a.at - b.at);
  const reuse: SessionChatReuse[] = [], changed: SessionChatItem[] = [];
  let through = 0;
  for (const match of matches) {
    if (match.at < through) continue;
    changed.push(...items.slice(through, match.at));
    const last = reuse.at(-1);
    if (last && !last.append && !match.append && !last.textSource && !match.textSource &&
        match.at === through && last.from + last.count === match.from)
      reuse[reuse.length - 1] = { ...last, count: last.count + match.count };
    else reuse.push(match);
    through = match.at + match.count;
  }
  changed.push(...items.slice(through));
  return { ...version, items: changed, reuse };
}
