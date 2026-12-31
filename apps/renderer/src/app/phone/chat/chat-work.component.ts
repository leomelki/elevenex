import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { ChatExchange } from '../../conversation';
import { IconComponent } from '../../ui';
import { ChatSession } from './chat-session';
import { ChatStepComponent } from './chat-step.component';

const pageSize = 40;

@Component({
  selector: 'ex-phone-chat-work',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, ChatStepComponent],
  templateUrl: './chat-work.component.html',
  styleUrl: './panel-content.css',
})
export class ChatWorkComponent {
  readonly turn = input.required<ChatExchange>();
  protected readonly session = inject(ChatSession);
  private readonly id = computed(() => this.turn().id);
  private readonly saved = computed(() => !!this.turn().deferredWork);
  // Anchor an earlier page by its end so the first partial page never overlaps
  // its neighbour and a streaming append cannot move the reader through it.
  private readonly edge = signal<number | null>(null);
  private readonly end = computed(() => Math.min(this.edge() ?? Infinity, this.turn().steps.length));
  protected readonly offset = computed(() => Math.max(this.end() - pageSize, 0));
  protected readonly rows = computed(() => this.turn().steps.slice(this.offset(), this.end()));
  protected readonly after = computed(() => this.turn().steps.length - this.end());
  constructor() {
    effect(onCleanup => {
      const id = this.id();
      if (!this.saved()) return;
      untracked(() => this.session.chat.work.toggle(id, true));
      onCleanup(() => this.session.chat.work.toggle(id, false));
    });
  }

  protected move(direction: -1 | 1, anchor: HTMLElement): void {
    this.edge.set(direction < 0 ? this.offset() : this.after() <= pageSize ? null : this.end() + pageSize);
    anchor.scrollIntoView({ block: 'start', behavior: 'instant' });
    anchor.focus({ preventScroll: true });
  }
}
