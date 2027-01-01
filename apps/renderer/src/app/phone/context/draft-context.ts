import { DOCUMENT } from '@angular/common';
import { Injectable, effect, inject, signal } from '@angular/core';
import type { ChatSelection } from '../../session-chat/session-chat.store';
import type { ThreadRoute } from '../navigation/phone-route';
import type { PhoneWorkspace } from '../phone-workspace';

export interface DraftContext {
  readonly kind: 'browser-image';
  readonly file: File;
  readonly preview: string;
}

interface Transfer {
  readonly hub: PhoneWorkspace;
  readonly route: ThreadRoute;
  readonly target: ChatSelection;
  readonly context: DraftContext;
}

/** One visit, not a mailbox. Back, even to the same thread, cannot replay a transfer. */
@Injectable({ providedIn: 'root' })
export class DraftHandoff {
  private readonly pending = signal<Transfer | null>(null);
  private readonly document = inject(DOCUMENT);
  readonly images = new WeakSet<File>();

  constructor() {
    effect(cleanup => {
      const transfer = this.pending();
      if (!transfer) return;
      const { hub, route, target } = transfer;
      const expire = () => {
        if (this.pending() === transfer) this.pending.set(null);
      };
      if (hub.nav.route() !== route || hub.scope() !== target.scopeId || this.document.hidden || hub.error()) {
        expire();
        return;
      }
      const timer = setTimeout(expire, 30_000);
      this.document.addEventListener('visibilitychange', expire);
      cleanup(() => {
        clearTimeout(timer);
        this.document.removeEventListener('visibilitychange', expire);
      });
    });
  }

  review(hub: PhoneWorkspace, target: ChatSelection, context: DraftContext): void {
    if (hub.scope() !== target.scopeId || hub.task()?.id !== target.taskId || this.document.hidden) return;
    const route: ThreadRoute = { screen: 'thread', taskId: target.taskId, sessionId: target.sessionId };
    hub.nav.open(route);
    if (hub.nav.route() === route) this.pending.set({ hub, target, route, context });
  }

  take(hub: PhoneWorkspace, route: ThreadRoute): Transfer | null {
    const transfer = this.pending();
    if (!transfer || transfer.hub !== hub || transfer.route !== route || hub.nav.route() !== route ||
        this.document.hidden || hub.scope() !== transfer.target.scopeId) return null;
    this.pending.set(null);
    return transfer;
  }
}
