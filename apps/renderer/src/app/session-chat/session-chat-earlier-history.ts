import type { BackendResult, SessionChatPage, SessionChatRead } from '@elevenex/shared';
import type { SessionChatClient } from '../backend/session-chat-client.service';

type HistoryRead = Pick<SessionChatRead, 'taskId' | 'sessionId' | 'loadingMode' | 'summarizeCompleted' | 'summarizeRecent'>;
export interface EarlierChatRead {
  readonly requestId: string;
  readonly result: Promise<BackendResult<SessionChatPage>>;
}

/** One adjacent page can be loading or ready just outside the mounted window.
 * A reader reaching that edge takes ownership of the very same request. */
export class SessionChatEarlierHistory {
  private page?: EarlierChatRead & { readonly before: string; readonly scope: string; pending: boolean };

  constructor(private readonly client: SessionChatClient) {}

  clear(): void {
    if (this.page?.pending) this.client.cancel(this.page.scope, this.page.requestId);
    this.page = undefined;
  }

  take(before: string): EarlierChatRead | undefined {
    if (this.page?.before !== before) return;
    const page = this.page;
    this.page = undefined;
    return page;
  }

  async fill(scope: string, input: HistoryRead, edge: string,
    prepend: (before: string, page: SessionChatPage) => 'applied' | 'cached' | 'stale',
  ): Promise<void> {
    this.clear();
    const visited = new Set<string>();
    let before: string | null = edge;
    while (before && !visited.has(before)) {
      visited.add(before);
      const requestId = crypto.randomUUID();
      const result = this.client.read(scope, { ...input, requestId, before, deferToolDetails: true });
      const entry = { scope, requestId, before, result, pending: true };
      this.page = entry;
      const reply = await result;
      entry.pending = false;
      if (this.page !== entry) return;
      if (!reply.ok || !reply.value.items.length || reply.value.items.some(item => item.id === before) ||
          (reply.value.before && visited.has(reply.value.before))) {
        this.clear();
        return;
      }
      const outcome = prepend(before, reply.value);
      if (outcome === 'cached') return;
      this.page = undefined;
      before = outcome === 'applied' ? reply.value.before : null;
    }
  }
}
