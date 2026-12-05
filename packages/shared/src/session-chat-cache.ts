import { SESSION_CHAT_OPENING_RECORDS, type SessionChatItem, type SessionChatTextSource } from './session-chat';

/** Positions in the authoritative opening and in the immutable cached window. */
export interface SessionChatReuse {
  readonly at: number;
  readonly from: number;
  readonly count: number;
  readonly append?: string;
  readonly textSource?: SessionChatTextSource;
}

export interface SessionChatCacheBlock {
  readonly from: number;
  readonly count: number;
  readonly anchor: string;
  readonly digest: string;
  readonly textLength?: number;
  readonly textSource?: SessionChatTextSource;
}

export const SESSION_CHAT_CACHE_BLOCKS = 48;

/** The anchor only locates a candidate. Its full contents, including IDs,
 * must match a SHA-256 digest before any record can be reused. */
export function chatCacheAnchor(id: string): string {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16);
}

/** IPC validation reconstructs objects in schema order. Hash JSON values
 * independently of property insertion order on either side of the bridge. */
export function chatCacheBlockJson(items: readonly SessionChatItem[]): string {
  return JSON.stringify(items, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

/** A bounded, versioned query value. It contains hashes and sizes only. */
export function parseChatCacheProof(value: unknown): readonly SessionChatCacheBlock[] | undefined {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith('1_')) return;
  const parts = value.slice(2).split('_');
  if (parts.length > SESSION_CHAT_CACHE_BLOCKS) return;
  const blocks: SessionChatCacheBlock[] = [];
  let from = 0;
  for (const [index, part] of parts.entries()) {
    const match = /^([1-9]\d{0,3})\.([0-9a-f]{1,8})\.([0-9a-f]{64})(?:\.(0|[1-9]\d{0,4})(?:\.([1-9]\d{0,15})\.([0-9a-f]{64}))?)?$/.exec(part);
    if (!match || match[0] !== part) return;
    const count = Number(match[1]);
    if (from + count > SESSION_CHAT_OPENING_RECORDS) return;
    const textLength = match[4] === undefined ? undefined : Number(match[4]);
    if (textLength !== undefined && (count !== 1 || index !== parts.length - 1 || textLength > 64000)) return;
    const textSource = match[5] ? { total: Number(match[5]), revision: match[6]! } : undefined;
    if (textSource && (!Number.isSafeInteger(textSource.total) || textSource.total <= textLength!)) return;
    blocks.push({ from, count, anchor: match[2]!, digest: match[3]!, textLength, textSource });
    from += count;
  }
  return blocks;
}
