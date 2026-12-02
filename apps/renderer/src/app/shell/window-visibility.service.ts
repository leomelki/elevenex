import { DOCUMENT } from '@angular/common';
import { computed, DestroyRef, Injectable, inject, signal } from '@angular/core';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';

/** Some Windows configurations keep the document visible after minimizing Electron. */
@Injectable({ providedIn: 'root' })
export class WindowVisibilityService {
  private readonly document = inject(DOCUMENT);
  private readonly minimized = signal(false);
  private readonly documentHidden = signal(this.document.hidden);
  readonly nativeHidden = this.minimized.asReadonly();
  readonly hidden = computed(() => this.nativeHidden() || this.documentHidden());

  constructor() {
    const bridge = inject(ELEVENEX_BRIDGE);
    const destroy = inject(DestroyRef);
    // CDK overlays are siblings of the application root. Both surfaces must
    // suspend their looping animations when the containing window is hidden.
    const updateMotion = () => this.document.documentElement.classList.toggle('ex-window-hidden', this.hidden());
    const visibilityChanged = () => {
      this.documentHidden.set(this.document.hidden);
      updateMotion();
    };
    visibilityChanged();
    this.document.addEventListener('visibilitychange', visibilityChanged);
    let receivedEvent = false;
    const stop = bridge?.onWindowHiddenChanged?.(hidden => {
      receivedEvent = true;
      this.minimized.set(hidden);
      updateMotion();
    });
    destroy.onDestroy(() => {
      stop?.();
      this.document.removeEventListener('visibilitychange', visibilityChanged);
      this.document.documentElement.classList.remove('ex-window-hidden');
    });
    void bridge?.windowHidden?.().then(hidden => {
      if (!receivedEvent && !destroy.destroyed) {
        this.minimized.set(hidden);
        updateMotion();
      }
    }, () => undefined);
  }
}
