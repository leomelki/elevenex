import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';

/** Follow the software keyboard without resizing the page during pinch zoom. */
@Injectable()
export class PhoneViewport {
  readonly height = signal<number | null>(null);
  readonly top = signal(0);
  readonly keyboard = signal(false);

  constructor() {
    const document = inject(DOCUMENT), view = document.defaultView!, viewport = view.visualViewport;
    let baseline = view.innerHeight, width = view.innerWidth;
    let frame = 0, reveal = 0;
    const measure = () => {
      if (viewport && Math.abs(viewport.scale - 1) > 0.02) return;
      const height = Math.round(viewport?.height ?? view.innerHeight);
      if (width !== view.innerWidth) { baseline = view.innerHeight; width = view.innerWidth; }
      const field = document.activeElement;
      const editing = field?.matches('textarea, input, [contenteditable=true]');
      if (!editing) baseline = view.innerHeight;
      const keyboard = !!editing && Math.max(baseline, view.innerHeight) - height > 80;
      // Some WebViews shrink before they scroll. Only reveal on the resize
      // itself, never while somebody is scrolling through the transcript.
      if (keyboard && field && (this.height() !== height || !this.keyboard())) {
        view.cancelAnimationFrame(reveal);
        reveal = view.requestAnimationFrame(() => {
          if (field !== document.activeElement || !this.keyboard() || !field.closest('ex-phone')) return;
          const rect = field.getBoundingClientRect();
          if (rect.top < this.top() || rect.bottom > this.top() + height) {
            field.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          }
        });
      }
      this.height.set(height);
      this.top.set(Math.max(0, Math.round(viewport?.offsetTop ?? 0)));
      this.keyboard.set(keyboard);
    };
    const update = () => {
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(measure);
    };
    measure();
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    view.addEventListener('resize', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    inject(DestroyRef).onDestroy(() => {
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      view.removeEventListener('resize', update);
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', update);
      view.cancelAnimationFrame(frame);
      view.cancelAnimationFrame(reveal);
    });
  }
}
