import { signal } from '@angular/core';
import type { SessionChatItem, SessionChatRecord } from '@elevenex/shared';
import type { SessionChatClient } from '../backend/session-chat-client.service';
import type { ChatSelection } from './session-chat.store';
import { chatBodyRevision, type SessionChatBodyCache } from './session-chat-body-cache';

const CONCURRENT_READS = 2;

function isMessage(record: SessionChatRecord): boolean {
  return record.kind !== 'tool_use' && record.kind !== 'tool_result';
}

/** A message of which only the beginning came with its row. */
type LongRecord = SessionChatRecord & { readonly textSource: NonNullable<SessionChatRecord['textSource']> };
function isLong(record: SessionChatRecord): record is LongRecord {
  return !!record.textSource && isMessage(record);
}

interface Body {
  readonly source: LongRecord;
  readonly text: string;
}
interface Read {
  readonly source: LongRecord;
  readonly requestId: string;
  cancelled?: true;
}

/** Reassemble only mounted messages. Wire items and replay cursors stay intact. */
export class SessionChatMessageBodies {
  private readonly bodies = signal<ReadonlyMap<string, Body>>(new Map());
  private readonly projected = new WeakMap<SessionChatItem, SessionChatItem>();
  private readonly turns = new WeakMap<SessionChatRecord, readonly SessionChatRecord[]>();
  private readonly reads = new Map<string, Read>();
  private readonly attempted = new Map<string, string>();
  private desired = new Map<string, LongRecord>();
  private selection: ChatSelection | null = null;
  private available = false;

  constructor(private readonly client: Pick<SessionChatClient, 'content' | 'cancel'>, private readonly cache?: SessionChatBodyCache) {}

  select(selection: ChatSelection | null, retain = false): void {
    this.pause();
    this.selection = selection;
    if (!retain) {
      this.desired.clear();
      this.bodies.set(new Map());
    }
  }

  pause(): void {
    this.available = false;
    for (const id of this.reads.keys()) this.cancel(id);
    this.attempted.clear();
  }

  sync(records: readonly SessionChatRecord[], available: boolean): void {
    if (!available && this.available) this.pause();
    this.available = available;
    let desired: Map<string, LongRecord> | undefined;
    for (const record of records) {
      if (!isLong(record)) continue;
      desired ??= new Map();
      desired.set(record.id, record);
    }
    if (!desired && !this.desired.size) return;
    this.desired = desired ?? new Map();
    for (const [id, read] of this.reads) {
      const current = this.desired.get(id);
      if (!current || !this.compatible(read.source, current)) this.cancel(id);
    }
    for (const id of this.attempted.keys())
      if (!this.desired.has(id)) this.attempted.delete(id);
    const bodies = this.bodies();
    const retained = new Map([...bodies].filter(([id, body]) => {
      const current = this.desired.get(id);
      return current && this.compatible(body.source, current);
    }));
    let restored = false;
    if (this.selection && this.cache) for (const [id, source] of this.desired) {
      if (retained.get(id)?.source.textSource.revision === source.textSource.revision) continue;
      const text = this.cache.get(this.selection, source);
      if (text !== undefined) { retained.set(id, { source, text }); restored = true; }
    }
    if (restored || retained.size !== bodies.size) this.bodies.set(retained);
    this.pump();
  }

  text(record: SessionChatItem): SessionChatItem {
    if (!isLong(record)) return record;
    const body = this.bodies().get(record.id), text = body && this.compatible(body.source, record) ? body.text : record.text;
    if (text === record.text) return record;
    const existing = this.projected.get(record);
    if (existing?.text === text) return existing;
    const projected = { ...record, text };
    this.projected.set(record, projected);
    return projected;
  }

  items(records: readonly SessionChatRecord[]): readonly SessionChatRecord[] {
    let projected: SessionChatRecord[] | undefined;
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!;
      const text = this.text(record);
      if (text === record) continue;
      projected ??= records.slice();
      projected[index] = text;
    }
    return projected ?? records;
  }

  reply(record: SessionChatRecord, reply: readonly SessionChatRecord[]): readonly SessionChatRecord[] {
    const projected = this.items(reply);
    if (projected === reply) return reply;
    const existing = this.turns.get(record);
    if (existing?.length === projected.length && projected.every((row, index) => row === existing[index])) return existing;
    this.turns.set(record, projected);
    return projected;
  }

  private compatible(previous: LongRecord, current: LongRecord): boolean {
    if (previous.textSource.revision === current.textSource.revision) return true;
    // Keep an already verified prefix on screen while the engine advertises an
    // append. The content reader verifies the revision before adding any text.
    return current.textSource.total > previous.textSource.total && previous.text === current.text;
  }

  private cancel(id: string): void {
    const read = this.reads.get(id);
    if (!read || read.cancelled) return;
    read.cancelled = true;
    this.reads.delete(id);
    this.attempted.delete(id);
    if (this.selection) this.client.cancel(this.selection.scopeId, read.requestId);
  }

  private pump(): void {
    const selection = this.selection;
    if (!selection || !this.available) return;
    // Prefer the newest mounted messages over earlier pages.
    for (const source of [...this.desired.values()].reverse()) {
      if (this.reads.size >= CONCURRENT_READS) break;
      const key = source.textSource.revision;
      if (this.reads.has(source.id) || this.attempted.get(source.id) === key ||
          this.bodies().get(source.id)?.source.textSource.revision === key) continue;
      const read: Read = { source, requestId: crypto.randomUUID() };
      this.reads.set(source.id, read);
      this.attempted.set(source.id, key);
      void this.load(selection, read).finally(() => {
        if (this.reads.get(source.id) !== read) return;
        this.reads.delete(source.id);
        this.pump();
      });
    }
  }

  private async load(selection: ChatSelection, read: Read): Promise<void> {
    const { source, requestId } = read, { textSource } = source, { total } = textSource;
    let cachedPrefix = this.cache?.prefix(selection, source);
    const first = cachedPrefix ?? source.text, chunks = [first];
    let offset = first.length;
    while (!read.cancelled) {
      const result = await this.client.content(selection.scopeId, {
        taskId: selection.taskId, sessionId: selection.sessionId, itemId: source.id,
        part: 'text', offset, requestId, textSource,
      });
      if (read.cancelled) return;
      if (!result.ok) {
        // A rejected revision cannot keep an older body as the settled reply.
        const current = this.desired.get(source.id);
        if (current?.textSource.revision === textSource.revision && this.bodies().has(source.id)) {
          const bodies = new Map(this.bodies());
          bodies.delete(source.id);
          this.bodies.set(bodies);
        }
        return;
      }
      const page = result.value;
      const end = offset + page.text.length;
      if (page.itemId !== source.id || page.part !== 'text' || page.offset !== offset ||
          page.total !== total || page.revision !== textSource.revision ||
          end > total || (page.nextOffset === null ? end !== total : page.nextOffset !== end || end <= offset || end >= total)) return;
      chunks.push(page.text);
      if (page.nextOffset === null) {
        if (cachedPrefix) {
          const revision = await chatBodyRevision(chunks.join('')).catch(() => undefined);
          if (read.cancelled) return;
          if (revision !== textSource.revision) {
            if (this.bodies().get(source.id)?.text === cachedPrefix)
              this.bodies.update(previous => { const next = new Map(previous); next.delete(source.id); return next; });
            cachedPrefix = undefined;
            chunks.length = 0;
            chunks.push(source.text);
            offset = source.text.length;
            continue;
          }
        }
        break;
      }
      offset = page.nextOffset;
    }
    const current = this.desired.get(source.id);
    if (!current || !this.compatible(source, current)) return;
    const text = chunks.join('');
    const previous = this.bodies().get(source.id);
    if (previous?.text === text && previous.source.textSource.revision === textSource.revision) return;
    this.cache?.remember(selection, source, text);
    this.bodies.update(previous => new Map(previous).set(source.id, { source, text }));
  }
}
