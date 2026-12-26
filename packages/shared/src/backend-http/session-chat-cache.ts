import { parseChatCacheProof, SESSION_CHAT_CACHE_BLOCKS, type SessionChatReuse } from '../session-chat-cache';
import { SESSION_CHAT_OPENING_RECORDS } from '../session-chat';
import { chatObject, invalid, parseChatTextSource } from './session-chat-values';

export function chatCacheProof(value: unknown, opening: unknown): string | undefined {
  if (value === undefined) return;
  if (!opening || typeof value !== 'string' || !parseChatCacheProof(value)) throw new Error('Invalid conversation cache validator.');
  return value;
}

function offset(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > SESSION_CHAT_OPENING_RECORDS) throw invalid();
  return value;
}

export function parseChatReuse(value: unknown, proof: string | undefined, changed: number): readonly SessionChatReuse[] {
  const blocks = parseChatCacheProof(proof);
  if (!blocks || !Array.isArray(value) || !value.length || value.length > SESSION_CHAT_CACHE_BLOCKS) throw invalid();
  const end = blocks.at(-1)!.from + blocks.at(-1)!.count;
  const boundaries = new Set([...blocks.map(block => block.from), end]);
  const used = new Uint8Array(end);
  let retained = 0, through = 0;
  return value.map(entry => {
    const raw = chatObject(entry), at = offset(raw['at']), from = offset(raw['from']), count = offset(raw['count']);
    if (!count || !boundaries.has(from) || !boundaries.has(from + count) || at < through || at - retained > changed) throw invalid();
    for (let i = from; i < from + count; i++) {
      if (used[i]) throw invalid();
      used[i] = 1;
    }
    retained += count;
    through = at + count;
    if (retained + changed > SESSION_CHAT_OPENING_RECORDS) throw invalid();
    const append = raw['append'];
    const textSource = raw['textSource'] === undefined ? undefined : parseChatTextSource(raw['textSource']);
    if (append === undefined && !textSource) return { at, from, count };
    const tail = blocks.at(-1)!;
    if (tail.from !== from || count !== 1 || tail.textLength === undefined ||
        (append !== undefined && (typeof append !== 'string' || !append.length))) throw invalid();
    const length = tail.textLength + (append?.length ?? 0);
    if (length > 64000 || (textSource && textSource.total <= length)) throw invalid();
    return { at, from, count, ...(append ? { append } : {}), ...(textSource ? { textSource } : {}) };
  });
}
