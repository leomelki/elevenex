import type { SessionChatInbound, SessionChatNotice } from '@elevenex/shared';
import type { AgentTranscriptItem } from './agent-runtime.types.js';

type NoticeParts = Pick<AgentTranscriptItem, 'isError'> & {
  kind: 'system';
  notice: SessionChatNotice;
  content: string;
  isSynthetic: true;
};
const RETAINED_NOTICES = 64;
const RETAINED_CONTENT_CHARS = 256_000;

function retainedCharacters(item: AgentTranscriptItem): number {
  return (item.content?.length ?? 0) + (item.agentMessage?.body?.length ?? 0);
}

/** Match the desktop title limit. Keep provider diagnostics small and display them as text. */
export function transcriptNotice(
  kind: SessionChatNotice['kind'], title: string, detail?: unknown, tone: SessionChatNotice['tone'] = 'info',
  inbound?: SessionChatInbound,
): NoticeParts {
  const heading = title.slice(0, 480).replace(/\s+/g, ' ').trim().slice(0, 240);
  const body = typeof detail === 'string' ? detail.slice(0, 4000).trim() : '';
  const name = inbound?.name?.replace(/\s+/g, ' ').trim().slice(0, 240);
  const delivered = kind === 'agent' && inbound
    ? { inbound: { delivery: inbound.delivery, ...(name ? { name } : {}), ...(inbound.withheld ? { withheld: true as const } : {}) } }
    : {};
  return {
    kind: 'system', notice: { kind, title: heading, tone, ...delivered },
    content: body ? heading + '\n\n' + body : heading,
    isSynthetic: true, ...(tone === 'danger' ? { isError: true } : {}),
  };
}

/**
 * Some runtime notifications have no provider history equivalent. Keep a
 * bounded per-session tail while the engine is running. Prefer saved rows when
 * they arrive, preserving the append order of the provider's original log.
 */
export class TranscriptNoticeTail {
  private readonly rows = new Map<string, AgentTranscriptItem>();
  private characters = 0;

  constructor(
    private readonly alias: (item: AgentTranscriptItem) => string | undefined = () => undefined,
    private readonly preferRetained: (live: AgentTranscriptItem, saved: AgentTranscriptItem) => boolean = () => false,
  ) {}

  remember(item: AgentTranscriptItem): void {
    const previous = this.rows.get(item.id);
    if (previous && this.preferRetained(previous, item)) return;
    const observedAt = previous?.timestamp;
    this.remove(item.id);
    const characters = retainedCharacters(item);
    if (characters > RETAINED_CONTENT_CHARS) return;
    this.rows.set(item.id, observedAt ? { ...item, timestamp: observedAt } : item);
    this.characters += characters;
    while (this.rows.size > RETAINED_NOTICES || this.characters > RETAINED_CONTENT_CHARS)
      this.remove(this.rows.keys().next().value!);
  }

  private remove(id: string): void {
    const removed = this.rows.get(id);
    if (!removed) return;
    this.characters -= retainedCharacters(removed);
    this.rows.delete(id);
  }

  clear(): void {
    this.rows.clear();
    this.characters = 0;
  }

  /** Match duplicate task/marker deliveries when older providers use a second ID. */
  equivalent(item: AgentTranscriptItem): AgentTranscriptItem | undefined {
    const key = this.alias(item);
    if (!key) return;
    const at = Date.parse(item.timestamp);
    for (const candidate of this.rows.values())
      if (this.alias(candidate) === key && Math.abs(Date.parse(candidate.timestamp) - at) < 10_000) return candidate;
  }

  merge(saved: AgentTranscriptItem[], live: readonly AgentTranscriptItem[]): AgentTranscriptItem[] {
    if (!this.rows.size) return saved;
    const pending = new Map(this.rows);
    for (const row of live) pending.delete(row.id);
    if (!pending.size) return saved;
    const pendingAliases = new Map<string, AgentTranscriptItem[]>();
    for (const item of pending.values()) {
      const key = this.alias(item);
      if (!key) continue;
      const matches = pendingAliases.get(key);
      if (matches) matches.push(item);
      else pendingAliases.set(key, [item]);
    }
    let restored = saved;
    for (const [index, row] of saved.entries()) {
      if (!pending.size) break;
      const key = pendingAliases.size ? this.alias(row) : undefined;
      const matches = key ? pendingAliases.get(key) : undefined;
      let closest = pending.get(row.id);
      if (!closest && matches) {
        const time = Date.parse(row.timestamp);
        let distance = 10_000;
        for (const candidate of matches) {
          const difference = Math.abs(Date.parse(candidate.timestamp) - time);
          if (difference < distance && pending.has(candidate.id)) {
            closest = candidate;
            distance = difference;
          }
        }
      }
      if (closest) {
        pending.delete(closest.id);
        if (this.preferRetained(closest, row)) {
          if (restored === saved) restored = [...saved];
          restored[index] = { ...closest, id: row.id, timestamp: row.timestamp, transcriptMessageId: row.transcriptMessageId };
        } else this.remove(closest.id);
      }
    }
    if (!pending.size) return restored;
    const notices = [...pending.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const result: AgentTranscriptItem[] = [];
    let next = 0;
    for (const row of restored) {
      const time = Date.parse(row.timestamp);
      while (next < notices.length && Date.parse(notices[next].timestamp) < time)
        result.push(notices[next++]);
      result.push(row);
    }
    return result.concat(notices.slice(next));
  }
}
