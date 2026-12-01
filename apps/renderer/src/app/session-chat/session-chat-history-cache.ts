import { SESSION_CHAT_OPENING_BYTES, type SessionChatItem, type SessionChatState } from '@elevenex/shared';
import { ChatOpeningWindow, promptBefore } from './session-chat-tail';
import type { ChatSelection } from './session-chat.store';

interface ChatSnapshot {
  readonly items: readonly SessionChatItem[];
  readonly leadingPrompt: SessionChatItem | null;
  readonly state: SessionChatState;
  readonly before: string | null;
}

/** Window-local reading snapshots. The workspace verifies machine identity on
 * scope recovery and clears this cache on a machine change. */
export class SessionChatHistoryCache {
  readonly window = new ChatOpeningWindow();
  private readonly snapshots = new Map<number, ChatSnapshot & { readonly taskId: number }>();

  constructor(private readonly currentScope: () => string) {}

  clear(): void { this.snapshots.clear(); }

  remember({ scopeId, taskId, sessionId }: ChatSelection, snapshot: ChatSnapshot): void {
    if (scopeId !== this.currentScope()) return;
    this.snapshots.delete(sessionId);
    // Keep a usable suffix and the prompt that owns it even for oversized histories.
    const cut = snapshot.items.length - this.window.suffixLength(snapshot.items);
    const items = cut ? snapshot.items.slice(cut) : snapshot.items;
    if (cut && !items.length) return;
    const leadingPrompt = cut && items[0]?.kind === 'user' ? null : promptBefore(snapshot.items, cut) ?? snapshot.leadingPrompt;
    const metadata = this.window.byteLength(snapshot.state) + (leadingPrompt ? this.window.byteLength(leadingPrompt) : 0);
    if (metadata > SESSION_CHAT_OPENING_BYTES) return;
    this.snapshots.set(sessionId, { ...snapshot, taskId, items, leadingPrompt, before: cut ? items[0]!.id : snapshot.before });
    if (this.snapshots.size > 5) this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  get({ scopeId, taskId, sessionId }: ChatSelection): ChatSnapshot | undefined {
    const snapshot = this.snapshots.get(sessionId);
    return scopeId === this.currentScope() && snapshot?.taskId === taskId ? snapshot : undefined;
  }
}
