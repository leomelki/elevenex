import { DestroyRef, ElementRef, afterEveryRender, inject } from '@angular/core';

/** On their way out these still have the focus, and take it along. */
const LEAVING = '.gone, .depart';

const usable = (element: HTMLElement) => element.isConnected && !element.matches(':disabled') &&
  !element.closest(`[inert], [hidden], ${LEAVING}`) && (element.checkVisibility?.({ visibilityProperty: true }) ?? true);

/**
 * A control that did its work can be gone, and one whose work is under way is closed for a moment. Somebody who
 * works with the keyboard goes on from the same control, or from what took its place. Call it while the component
 * is made.
 */
export function keepFocus({ within, pending, moved }: {
  /** The places in this component whose controls are followed. */
  readonly within: string;
  /** Something is under way, so what is closed now can come back. */
  readonly pending: () => boolean;
  /** The control is gone for good. Puts the focus where the work goes on. */
  readonly moved: () => void;
}): void {
  const root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement, document = root.ownerDocument;
  let held: HTMLElement | null = null, closed = false;
  const focused = ({ target }: Event) => {
    held = target instanceof HTMLElement && root.contains(target) && target.closest(within) ? target : null;
    closed = false;
  };
  const pointed = () => { held = null; };
  document.addEventListener('focusin', focused, true);
  document.addEventListener('pointerdown', pointed, true);
  inject(DestroyRef).onDestroy(() => {
    document.removeEventListener('focusin', focused, true);
    document.removeEventListener('pointerdown', pointed, true);
  });
  afterEveryRender(() => {
    if (!held) return;
    const control = held, now = document.activeElement;
    if (now && now !== document.body && now !== control && !now.closest(LEAVING)) { held = null; return; }
    if (!usable(control)) {
      closed = true;
      if (pending()) return;
      held = null;
      moved();
    } else if (now !== control) {
      held = null;
      // Not closed means that somebody left it on purpose.
      if (closed) control.focus({ preventScroll: true });
    }
  });
}
