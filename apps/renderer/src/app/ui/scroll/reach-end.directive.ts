import { DestroyRef, Directive, ElementRef, afterNextRender, effect, inject, input, output, untracked } from '@angular/core';
import { nearestScrollContainer } from './scroll-container';

/**
 * Put on a sentinel after the last row of a paged list. While `exReachEnd` is
 * true, `reachEnd` fires when the sentinel comes within `reachEndMargin` of the
 * nearest scrolling ancestor's viewport, so the next page arrives before the
 * person gets there and a list never needs a “Show more” button.
 *
 * The check runs again whenever `reachEndKey` changes (pass the row count), so
 * a page too short to push the sentinel out of view still asks for the next one.
 * The owner coalesces duplicate requests and stops by clearing `exReachEnd`.
 */
@Directive({ selector: '[exReachEnd]' })
export class ReachEndDirective {
  readonly enabled = input(false, { alias: 'exReachEnd' });
  readonly reachEndKey = input<unknown>(null);
  /** How far ahead of the visible edge to ask, as a CSS length. */
  readonly reachEndMargin = input('240px');
  readonly reachEnd = output<void>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private observer: IntersectionObserver | null = null;

  constructor() {
    const destroyRef = inject(DestroyRef);
    // The root is only known once the sentinel is in the document.
    afterNextRender(() => {
      // Hosts without IntersectionObserver keep the list as loaded; nothing polls.
      if (typeof IntersectionObserver === 'undefined' || destroyRef.destroyed) return;
      this.observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting) && untracked(this.enabled)) this.reachEnd.emit();
      }, { root: nearestScrollContainer(this.host), rootMargin: `0px 0px ${untracked(this.reachEndMargin)} 0px` });
      this.watch();
    });
    effect(() => {
      this.enabled(); this.reachEndKey();
      untracked(() => this.watch());
    });
    destroyRef.onDestroy(() => { this.observer?.disconnect(); this.observer = null; });
  }

  /** Re-observing delivers a fresh intersection record for the current layout. */
  private watch(): void {
    if (!this.observer) return;
    this.observer.unobserve(this.host);
    if (this.enabled()) this.observer.observe(this.host);
  }
}
