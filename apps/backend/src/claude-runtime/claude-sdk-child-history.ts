import { getSubagentMessages, type GetSubagentMessagesOptions, type SessionMessage } from '@anthropic-ai/claude-agent-sdk';

export const SDK_CHILD_PAGE_SIZE = 300;
/** Where the SDK finds the parent conversation. */
export type ClaudeSdkSource = Pick<GetSubagentMessagesOptions, 'sessionStore'> & { dir: string };
interface Page {
  messages: SessionMessage[];
  currentNativePage: string;
  nextNativePage?: string;
}

/** The SDK indexes from the beginning. Seek to the last block using one-record
 * probes, then reuse its offset as the starting point for the next live read. */
export class ClaudeSdkChildHistory {
  private readonly latest = new Map<string, number>();
  private readonly pending = new Map<string, Promise<Page>>();

  read(sessionId: string, agentId: string, source: ClaudeSdkSource, cursor?: string): Promise<Page> {
    const key = JSON.stringify([sessionId, agentId, source.dir]);
    const request = key + (cursor ?? '');
    const prior = this.pending.get(request);
    if (prior) return prior;
    const fetch = (offset: number, limit: number) => getSubagentMessages(sessionId, agentId, { ...source, offset, limit });
    const read = this.page(key, cursor, fetch).finally(() => this.pending.delete(request));
    this.pending.set(request, read);
    return read;
  }

  private async page(key: string, cursor: string | undefined, fetch: (offset: number, limit: number) => Promise<SessionMessage[]>): Promise<Page> {
    const size = SDK_CHILD_PAGE_SIZE;
    if (cursor && !/^sdk:(0|[1-9]\d{0,8})$/.test(cursor)) throw new Error('Invalid child history page.');
    let block = cursor ? Number(cursor.slice(4)) : this.latest.get(key) ?? 0;
    let messages = await fetch(block * size, cursor ? size : size + 1);
    if (!cursor && block && !messages.length) {
      block = 0;
      messages = await fetch(0, size + 1);
    }
    if (!cursor && messages.length > size) {
      const start = block;
      let end = start + 2;
      // The lookahead already proved start + 1 exists.
      block++;
      while ((await fetch(end * size, 1)).length) {
        block = end;
        end = start + 2 * (end - start);
        if (end > 999_999_999) throw new Error('Child history offset exceeded.');
      }
      while (end - block > 1) {
        const mid = Math.floor((block + end) / 2);
        if ((await fetch(mid * size, 1)).length) block = mid;
        else end = mid;
      }
      messages = await fetch(block * size, size);
    }
    if (!cursor) {
      this.latest.delete(key);
      this.latest.set(key, block);
      if (this.latest.size > 64) this.latest.delete(this.latest.keys().next().value!);
    }
    return { messages, currentNativePage: 'sdk:' + block, ...(block ? { nextNativePage: 'sdk:' + (block - 1) } : {}) };
  }
}
