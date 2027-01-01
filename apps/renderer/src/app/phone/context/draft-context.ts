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

export interface TextReference {
  readonly kind: 'code' | 'diff' | 'report';
  readonly reference: string;
  readonly excerpt?: string;
}

export type IncomingContext = DraftContext | TextReference;

export interface DraftDestination extends ChatSelection {
  readonly projectId: number;
  readonly repoId: number;
  readonly branchName: string;
}

export function sameWorkspace(hub: PhoneWorkspace, target: Omit<DraftDestination, 'sessionId'>): boolean {
  const task = hub.task();
  return hub.scope() === target.scopeId && task?.id === target.taskId && task.projectId === target.projectId &&
    task.repoId === target.repoId && task.branchName === target.branchName && task.state === 'ready' && !task.archivedAt;
}

interface Transfer {
  readonly hub: PhoneWorkspace;
  readonly route: ThreadRoute;
  readonly target: DraftDestination;
  readonly context: IncomingContext;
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
      if (hub.nav.route() !== route || !sameWorkspace(hub, target) || this.document.hidden || hub.error()) {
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

  review(hub: PhoneWorkspace, selection: ChatSelection, context: IncomingContext): void {
    const task = hub.task();
    if (!task || this.document.hidden || hub.error()) return;
    const { projectId, repoId, branchName } = task;
    const target = { ...selection, projectId, repoId, branchName };
    if (!sameWorkspace(hub, target)) return;
    const route: ThreadRoute = { screen: 'thread', taskId: target.taskId, sessionId: target.sessionId };
    hub.nav.open(route);
    if (hub.nav.route() === route) this.pending.set({ hub, target, route, context });
  }

  take(hub: PhoneWorkspace, route: ThreadRoute): Transfer | null {
    const transfer = this.pending();
    if (!transfer || transfer.hub !== hub || transfer.route !== route || hub.nav.route() !== route ||
        this.document.hidden || !sameWorkspace(hub, transfer.target) || hub.error()) return null;
    this.pending.set(null);
    return transfer;
  }
}
