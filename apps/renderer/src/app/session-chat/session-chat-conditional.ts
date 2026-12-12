import type { SessionChatItem, SessionChatPage } from '@elevenex/shared';
import type { ChatOpeningWindow } from './session-chat-tail';

export async function chatCacheDigest(json: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export interface ChatOpeningBase {
  readonly known: string;
  readonly items: readonly SessionChatItem[];
}

/** Ranges have already passed main's wire checks. Use only the immutable
 * snapshot supplied to this particular request, never the current selection. */
export function restoreChatOpening(page: SessionChatPage, window: ChatOpeningWindow, base?: ChatOpeningBase): SessionChatPage | undefined {
  if (!page.reuse) return page;
  if (!base || !page.reset) return;
  const [whole] = page.reuse;
  if (!page.items.length && page.reuse.length === 1 && whole?.at === 0 && whole.from === 0 &&
      whole.count === base.items.length && !whole.append && !whole.textSource)
    return { ...page, reuse: undefined, items: base.items };
  const items: SessionChatItem[] = [];
  let changed = 0;
  for (const range of page.reuse) {
    const gap = range.at - items.length;
    if (gap < 0 || changed + gap > page.items.length || range.from + range.count > base.items.length) return;
    items.push(...page.items.slice(changed, changed + gap));
    changed += gap;
    const cached = base.items.slice(range.from, range.from + range.count);
    if (range.append !== undefined || range.textSource) {
      const row = cached[0];
      if (cached.length !== 1 || (row?.kind !== 'assistant' && row?.kind !== 'thinking')) return;
      items.push({ ...row, text: row.text + (range.append ?? ''),
        ...(range.textSource ? { textSource: range.textSource, truncated: true } : {}) });
    } else items.push(...cached);
  }
  items.push(...page.items.slice(changed));
  if (new Set(items.map(item => item.id)).size !== items.length || window.suffixLength(items) !== items.length) return;
  return { ...page, reuse: undefined, items };
}
