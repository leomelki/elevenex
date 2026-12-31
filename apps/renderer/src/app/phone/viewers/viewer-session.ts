import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { BackendResult } from '@elevenex/shared';
import type { EngineResource, PhoneTarget, PhoneViewer } from '../host/phone-engine';
import { PhoneWorkspace } from '../phone-workspace';

/** One instance per mounted route and lease. The outgoing page may retain pixels during Back. */
@Injectable()
export class ViewerSession {
  readonly hub = inject(PhoneWorkspace);
  readonly target: PhoneTarget = { scopeId: this.hub.scope()!, taskId: this.hub.taskId()! };
  private readonly path = this.hub.nav.key();
  private readonly owner = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);
  readonly visible = signal(!this.document.hidden);

  constructor() {
    const visibility = () => this.visible.set(!this.document.hidden);
    this.document.addEventListener('visibilitychange', visibility);
    this.owner.onDestroy(() => this.document.removeEventListener('visibilitychange', visibility));
  }

  current(): boolean {
    return !this.owner.destroyed && this.hub.scope() === this.target.scopeId &&
      this.hub.task()?.id === this.target.taskId && this.hub.nav.key() === this.path;
  }

  async read<T>(resource: EngineResource, decode: (value: unknown) => T, signal: AbortSignal,
    limit = 512 * 1024): Promise<BackendResult<T>> {
    if (this.current() && !signal.aborted) {
      try {
        const reply = await this.hub.connection.engine.request(this.target, resource, decode, { signal, limit });
        if (this.current() && !signal.aborted) return reply;
      } catch {
        return { ok: false, error: { code: 'invalid-response', message: 'Couldn’t read this task. Try again.' } };
      }
    }
    return { ok: false, error: { code: 'stale-scope', message: 'Reopen this task.' } };
  }

  open(view: PhoneViewer, signal: AbortSignal): WebSocket {
    if (!this.current() || !this.visible()) throw new Error('The task changed.');
    return this.hub.connection.engine.viewer(this.target, view, signal);
  }
}
