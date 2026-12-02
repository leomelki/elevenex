import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject } from '@angular/core';

/** Root class present while the user moves focus between stops with the keyboard. */
export const KEYBOARD_NAVIGATION_CLASS = 'ex-keyboard-nav';

/**
 * Chromium's `:focus-visible` also matches script-driven focus after any key
 * press, so containers that receive focus to keep a reading position (the
 * transcript, a jumped-to turn, a pane) would be framed after ordinary clicks
 * and typing. Only Tab/F6 navigation shows those container indicators; any
 * pointer press ends it. Controls keep the native heuristic.
 */
@Injectable({ providedIn: 'root' })
export class FocusNavigationService {
  constructor() {
    const document = inject(DOCUMENT);
    const root = document.documentElement;
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Tab' || event.key === 'F6') root.classList.add(KEYBOARD_NAVIGATION_CLASS);
    };
    const pointerdown = () => root.classList.remove(KEYBOARD_NAVIGATION_CLASS);
    // Capture phase: components may stop propagation of their own key handling.
    document.addEventListener('keydown', keydown, true);
    document.addEventListener('pointerdown', pointerdown, true);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('pointerdown', pointerdown, true);
      root.classList.remove(KEYBOARD_NAVIGATION_CLASS);
    });
  }
}
