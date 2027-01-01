import { DOCUMENT, DestroyRef, Directive, ElementRef, Injectable, afterNextRender, inject, input } from '@angular/core';

interface Spot { readonly left: number; readonly middle: number; readonly size: number; readonly at: number }

/** Longer than a page takes to open. After this a name is not on its way any more. */
const FRESH = 1500;

/** Where names stood on the page that is being left. One per connected workspace. */
@Injectable()
export class LeadTravel {
  private readonly document = inject(DOCUMENT);
  private readonly spots = new Map<string, Spot>();

  /** Called before the page changes, by whoever changes it. */
  leave(): void {
    this.spots.clear();
    for (const element of this.document.querySelectorAll<HTMLElement>('[data-travel-from]')) {
      const box = element.getBoundingClientRect(), key = element.dataset['travelFrom'];
      if (!key || !box.width || this.spots.has(key)) continue;
      this.spots.set(key, { left: box.left, middle: box.top + box.height / 2, size: letters(element), at: performance.now() });
    }
  }

  take(key: string): Spot | null {
    const spot = this.spots.get(key);
    this.spots.delete(key);
    return spot && performance.now() - spot.at < FRESH ? spot : null;
  }
}

function letters(element: HTMLElement): number { return parseFloat(getComputedStyle(element).fontSize) || 1; }

/** The title of a page whose way in is gone takes the focus, so keys and screen readers go on from there.
    A control that is still on screen, like a row of the sidebar, keeps it. */
@Directive({ selector: 'h1[exArrive]', host: { tabindex: '-1' } })
export class ArriveDirective {
  constructor() {
    const title = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement, page = inject(DOCUMENT);
    afterNextRender(() => {
      const focused = page.activeElement;
      if (!focused || focused === page.body || focused.closest('.depart')) title.focus({ preventScroll: true });
    });
  }
}

/** A name keeps its identity: it arrives from where it was read on the page before. */
@Directive({ selector: '[exTravelTo]' })
export class TravelToDirective {
  readonly exTravelTo = input.required<string>();

  constructor() {
    const travel = inject(LeadTravel, { optional: true });
    const element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    let animation: Animation | undefined;
    afterNextRender(() => {
      const spot = travel?.take(this.exTravelTo());
      if (!spot || !element.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const box = element.getBoundingClientRect();
      const x = spot.left - box.left, y = spot.middle - (box.top + box.height / 2);
      if (!box.width || Math.abs(x) + Math.abs(y) < 2) return;
      element.style.transformOrigin = '0 50%';
      animation = element.animate(
        [{ transform: `translate(${x}px, ${y}px) scale(${spot.size / letters(element)})` }, { transform: 'none' }],
        { duration: parseFloat(getComputedStyle(element).getPropertyValue('--dur-deliberate')) || 420, easing: 'cubic-bezier(.22, 1, .36, 1)' },
      );
    });
    inject(DestroyRef).onDestroy(() => animation?.cancel());
  }
}
