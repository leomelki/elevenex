import { DestroyRef, ElementRef, Injector, afterNextRender, inject, type AfterRenderRef } from '@angular/core';
import { PhoneNavigation } from '../navigation/phone-navigation';

/** PhonePage restores route visits. Within a visit, move focus with the
 * visible form and cancel a pending reveal if the person switches away. */
export class WorkFocus {
  private readonly nav = inject(PhoneNavigation);
  private readonly route = this.nav.route();
  private readonly injector = inject(Injector);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private request?: AfterRenderRef;
  private trigger?: string;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.request?.destroy());
  }

  remember(): void {
    this.trigger = this.root.querySelector<HTMLElement>(':focus')?.dataset['focus'];
  }

  move(key = this.trigger, block?: ScrollLogicalPosition): void {
    this.request?.destroy();
    if (!key) return;
    this.request = afterNextRender(() => {
      if (this.nav.route() !== this.route || !this.root.isConnected) return;
      const element = Array.from(this.root.querySelectorAll<HTMLElement>('[data-focus]'))
        .find(item => item.dataset['focus'] === key);
      if (!element || element.closest('[inert]') || element.matches(':disabled')) return;
      element.focus({ preventScroll: !!block });
      if (block) element.scrollIntoView?.({ block, inline: 'nearest' });
    }, { injector: this.injector });
  }
}
