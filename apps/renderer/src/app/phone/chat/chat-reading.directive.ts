import { DestroyRef, Directive, ElementRef, afterNextRender, afterRenderEffect, inject, untracked } from '@angular/core';
import { nearestScrollContainer } from '../../ui';
import { ChatSession } from './chat-session';

/**
 * The page follows the live end. While reading, pin the first visible turn
 * across a prepended page, tail eviction or a late image above that turn.
 */
@Directive({ selector: '[exChatReading]' })
export class ChatReadingDirective {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  // A live collection avoids rescanning Markdown and code descendants on scroll.
  private readonly turns = this.host.getElementsByTagName('ex-phone-chat-turn');
  private readonly session = inject(ChatSession);
  private readonly chat = this.session.chat;
  private area: HTMLElement | null = null;
  private anchor?: { turn: HTMLElement; top: number };
  private resize?: ResizeObserver;
  private readonly destroy = inject(DestroyRef);

  constructor() {
    afterNextRender(() => {
      this.area = nearestScrollContainer(this.host);
      if (!this.area) return;
      const scroll = () => this.measure();
      this.resize = new ResizeObserver(() => this.preserve());
      this.resize.observe(this.host);
      this.area.addEventListener('scroll', scroll, { passive: true });
      this.destroy.onDestroy(() => {
        this.resize?.disconnect();
        this.area?.removeEventListener('scroll', scroll);
      });
    });
    afterRenderEffect(() => {
      this.chat.windowRevision();
      untracked(() => this.preserve());
    });
  }

  private measure(): void {
    const area = this.area;
    if (!area || !this.session.target()) return;
    this.anchor = undefined;
    if (!this.chat.historical() && area.scrollHeight - area.clientHeight - area.scrollTop <= 40) return;
    const turns = this.turns, top = area.getBoundingClientRect().top;
    let left = 0, right = turns.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (turns[middle]!.getBoundingClientRect().bottom <= top) left = middle + 1;
      else right = middle;
    }
    const turn = turns[left];
    if (turn instanceof HTMLElement) this.anchor = { turn, top: turn.getBoundingClientRect().top - top };
  }

  private preserve(): void {
    const area = this.area, anchor = this.anchor;
    if (!area || !anchor || !this.session.target()) return;
    if (anchor.turn.isConnected) {
      const top = anchor.turn.getBoundingClientRect().top - area.getBoundingClientRect().top;
      if (Math.abs(top - anchor.top) >= 1) area.scrollTop += top - anchor.top;
    }
    this.measure();
  }

  page(direction: 'older' | 'newer'): void {
    if (!this.session.connected() || this.chat.historyLoading()) return;
    this.measure();
    if (direction === 'older') void this.chat.older();
    else void this.chat.newer();
  }

  jump(id: string): void {
    const turn = Array.from(this.turns).find(row => row.getAttribute('data-turn') === id);
    if (!(turn instanceof HTMLElement)) { this.session.notify('This turn is outside the loaded messages.'); return; }
    this.anchor = undefined;
    turn.scrollIntoView({ block: 'start', behavior: 'instant' });
    turn.focus({ preventScroll: true });
    this.measure();
  }

  release(): void { this.anchor = undefined; }
}
