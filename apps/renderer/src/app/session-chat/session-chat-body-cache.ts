import type { SessionChatRecord } from '@elevenex/shared';
import type { ChatSelection } from './session-chat.store';

/** Fully read, versioned message text. Legacy previews have no durable content
 * identity. Keep large bodies under a separate budget from transcript rows. */
export class SessionChatBodyCache {
  private readonly entries = new Map<string, { revision: string; text: string }>();
  private characters = 0;
  constructor(private readonly currentScope: () => string) {}

  clear(): void { this.entries.clear(); this.characters = 0; }

  private key(target: ChatSelection, row: SessionChatRecord): string {
    return JSON.stringify([target.taskId, target.sessionId, row.id]);
  }

  get(target: ChatSelection, row: SessionChatRecord): string | undefined {
    if (target.scopeId !== this.currentScope() || !row.textSource) return;
    const key = this.key(target, row), entry = this.entries.get(key);
    if (!entry || entry.revision !== row.textSource.revision || entry.text.length !== row.textSource.total || !entry.text.startsWith(row.text)) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.text;
  }

  /** A possible append. The content reader verifies the assembled SHA-256
   * before publishing it, since a rewrite can share the entire inline prefix. */
  prefix(target: ChatSelection, row: SessionChatRecord): string | undefined {
    if (target.scopeId !== this.currentScope() || !row.textSource || row.textSource.total > 2_000_000 || !globalThis.crypto?.subtle) return;
    const text = this.entries.get(this.key(target, row))?.text;
    return text && text.length > row.text.length && text.length < row.textSource.total && text.startsWith(row.text) ? text : undefined;
  }

  remember(target: ChatSelection, row: SessionChatRecord, text: string): void {
    if (target.scopeId !== this.currentScope() || !row.textSource || text.length !== row.textSource.total || text.length > 2_000_000) return;
    const key = this.key(target, row);
    this.characters += text.length - (this.entries.get(key)?.text.length ?? 0);
    this.entries.delete(key);
    this.entries.set(key, { revision: row.textSource.revision, text });
    while (this.entries.size > 64 || this.characters > 2_000_000) {
      const first = this.entries.keys().next().value!;
      this.characters -= this.entries.get(first)!.text.length;
      this.entries.delete(first);
    }
  }
}

/** Match the provider's UTF-16LE revision, including individual surrogate code units. */
export async function chatBodyRevision(text: string): Promise<string> {
  const bytes = new DataView(new ArrayBuffer(text.length * 2));
  for (let i = 0; i < text.length; i++) bytes.setUint16(i * 2, text.charCodeAt(i), true);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}
