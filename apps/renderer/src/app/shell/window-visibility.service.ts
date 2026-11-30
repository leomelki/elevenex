import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';

/** Some Windows configurations keep the document visible after minimizing Electron. */
@Injectable({ providedIn: 'root' })
export class WindowVisibilityService {
  private readonly hidden = signal(false);
  readonly nativeHidden = this.hidden.asReadonly();

  constructor() {
    const bridge = inject(ELEVENEX_BRIDGE);
    const destroy = inject(DestroyRef);
    let receivedEvent = false;
    const stop = bridge?.onWindowHiddenChanged?.(hidden => {
      receivedEvent = true;
      this.hidden.set(hidden);
    });
    destroy.onDestroy(() => stop?.());
    void bridge?.windowHidden?.().then(hidden => {
      if (!receivedEvent && !destroy.destroyed) this.hidden.set(hidden);
    }, () => undefined);
  }
}
