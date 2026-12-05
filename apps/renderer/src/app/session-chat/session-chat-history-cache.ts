import { createChatCacheProof, SESSION_CHAT_OPENING_BYTES, type SessionChatItem, type SessionChatState } from '@elevenex/shared';
import { ChatOpeningWindow, promptBefore } from './session-chat-tail';
import type { ChatSelection } from './session-chat.store';
import { chatCacheDigest, type ChatOpeningBase } from './session-chat-conditional';
import { SessionChatBodyCache } from './session-chat-body-cache';
import { startsChatTurn } from './session-chat-turn-boundary';

interface ChatSnapshot {
  readonly items: readonly SessionChatItem[];
  readonly leadingPrompt: SessionChatItem | null;
  readonly state: SessionChatState;
  readonly before: string | null;
  readonly cacheVersion?: 1;
}

/** Window-local reading snapshots. The workspace verifies machine identity on
 * scope recovery and clears this cache on a machine change. */
export class SessionChatHistoryCache {
  readonly window = new ChatOpeningWindow();
  readonly bodies: SessionChatBodyCache;
  private readonly snapshots = new Map<number, ChatSnapshot & { readonly taskId: number }>();
  private readonly proofs = new WeakMap<readonly SessionChatItem[], Promise<string | undefined>>();
  private idleProof?: number;

  constructor(private readonly currentScope: () => string) {
    this.bodies = new SessionChatBodyCache(currentScope);
  }

  async openingBase(items: readonly SessionChatItem[]): Promise<ChatOpeningBase | undefined> {
    let proof = this.proofs.get(items);
    if (!proof) {
      proof = createChatCacheProof(items, chatCacheDigest).catch(() => undefined);
      this.proofs.set(items, proof);
    }
    const known = await proof;
    return known ? { items, known } : undefined;
  }

  private cancelWarmup(): void {
    if (this.idleProof !== undefined) cancelIdleCallback(this.idleProof);
    this.idleProof = undefined;
  }

  clear(): void { this.cancelWarmup(); this.snapshots.clear(); this.bodies.clear(); }

  remember({ scopeId, taskId, sessionId }: ChatSelection, snapshot: ChatSnapshot): void {
    if (scopeId !== this.currentScope()) return;
    this.cancelWarmup();
    this.snapshots.delete(sessionId);
    // Keep a usable suffix and the prompt that owns it even for oversized histories.
    const cut = snapshot.items.length - this.window.suffixLength(snapshot.items);
    const items = cut ? snapshot.items.slice(cut) : snapshot.items;
    if (cut && !items.length) return;
    const leadingPrompt = cut && startsChatTurn(items[0]!) ? null : promptBefore(snapshot.items, cut) ?? snapshot.leadingPrompt;
    const metadata = this.window.byteLength(snapshot.state) + (leadingPrompt ? this.window.byteLength(leadingPrompt) : 0);
    if (metadata > SESSION_CHAT_OPENING_BYTES) return;
    this.snapshots.set(sessionId, { ...snapshot, taskId, items, leadingPrompt, before: cut ? items[0]!.id : snapshot.before });
    if (this.snapshots.size > 5) this.snapshots.delete(this.snapshots.keys().next().value!);
    if (snapshot.cacheVersion && items.length && !this.proofs.has(items) && typeof requestIdleCallback === 'function') {
      this.idleProof = requestIdleCallback(() => {
        this.idleProof = undefined;
        void this.openingBase(items);
      });
    }
  }

  get({ scopeId, taskId, sessionId }: ChatSelection): ChatSnapshot | undefined {
    const snapshot = this.snapshots.get(sessionId);
    return scopeId === this.currentScope() && snapshot?.taskId === taskId ? snapshot : undefined;
  }
}
