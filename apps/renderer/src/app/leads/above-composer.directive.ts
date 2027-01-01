import { DOCUMENT, DestroyRef, Directive, ElementRef, afterEveryRender, inject } from '@angular/core';

/**
 * Puts its element at the top of the chat's composer area, next to where the person writes.
 *
 * The workspace projects the conversation into the lead's page as a whole, and that conversation
 * has no slot for what belongs to a goal. So the element moves into the chat's `chatComposer` slot
 * once it is there. When the conversation is replaced it moves on, and without one it stays at home.
 */
@Directive({ selector: '[exAboveComposer]' })
export class AboveComposerDirective {
  constructor() {
    const element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const home = inject(DOCUMENT).createComment('above composer');
    afterEveryRender({
      mixedReadWrite: () => {
        const at = element.parentElement;
        if (at?.hasAttribute('chatComposer') && at.isConnected) return;
        if (!home.parentNode) element.before(home);
        const area = home.parentElement?.querySelector('[chatComposer]');
        if (area) area.prepend(element);
        else if (at !== home.parentElement) home.after(element);
      },
    });
    inject(DestroyRef).onDestroy(() => home.remove());
  }
}
