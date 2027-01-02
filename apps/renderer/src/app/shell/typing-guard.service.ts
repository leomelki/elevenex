import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject } from '@angular/core';

/** How long after the last letter a key still belongs to what was being written. */
const MOMENT = 1000;
const EDITABLE = 'input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], input[type="tel"], input[type="password"], input[type="number"], textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]';

const writes = ({ key }: KeyboardEvent) => [...key].length === 1 || ['Backspace', 'Delete', 'Dead', 'Process'].includes(key);
const editable = (target: EventTarget | null | undefined) => target instanceof Element ? target.closest<HTMLElement>(EDITABLE) : null;

/**
 * A field can close, be replaced or lose the focus by itself while somebody writes in it. The next letters would
 * then press whatever has the focus, or a plain shortcut. For a moment they go nowhere, or back to the field if it
 * is there again. Leaving a field with the pointer, Tab, Escape or a shortcut is a choice and ends this at once.
 */
@Injectable({ providedIn: 'root' })
export class TypingGuardService {
  private field: HTMLElement | null = null;
  private at = 0;
  /** It was sent, so what follows is something new. Enter may press a control then, a letter still may not. */
  private sent = false;

  constructor() {
    const document = inject(DOCUMENT), forget = () => { this.field = null; };
    const keydown = (event: KeyboardEvent) => this.key(event, document);
    // Before every other owner of a key.
    document.defaultView?.addEventListener('keydown', keydown, true);
    document.addEventListener('pointerdown', forget, true);
    inject(DestroyRef).onDestroy(() => {
      document.defaultView?.removeEventListener('keydown', keydown, true);
      document.removeEventListener('pointerdown', forget, true);
    });
  }

  private key(event: KeyboardEvent, document: Document): void {
    const field = editable(event.composedPath()[0]), plain = !event.ctrlKey && !event.metaKey && !event.altKey || event.getModifierState('AltGraph');
    if (['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock'].includes(event.key)) return;
    if (field) {
      const enter = event.key === 'Enter';
      this.field = event.isComposing || plain && (enter || writes(event)) ? field : null;
      this.at = event.timeStamp; this.sent = enter;
      return;
    }
    const before = this.field;
    if (!before || !plain || event.timeStamp - this.at > MOMENT || !writes(event) && event.key !== 'Enter' || this.sent && (event.key === 'Enter' || event.key === ' ')) { this.field = null; return; }
    this.at = event.timeStamp;
    event.stopImmediatePropagation();
    const active = document.activeElement;
    if (event.key !== 'Enter' && !this.sent && (!active || active === document.body) && open(before)) {
      // The letter itself follows the focus.
      before.focus({ preventScroll: true });
      if (document.activeElement === before) return;
    }
    event.preventDefault();
  }
}

function open(field: HTMLElement): boolean {
  return field.isConnected && !field.matches(':disabled') && !field.closest('[inert], [hidden]') && (field.checkVisibility?.({ visibilityProperty: true }) ?? true);
}
