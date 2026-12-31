import { ChangeDetectionStrategy, Component, computed, inject, input, resource, signal } from '@angular/core';
import { ChatSession } from './chat-session';

@Component({
  selector: 'ex-phone-chat-content',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './chat-content.component.html',
  styleUrl: './panel-content.css',
})
export class ChatContentComponent {
  readonly itemId = input.required<string>();
  protected readonly session = inject(ChatSession);
  protected readonly offsets = signal<readonly number[]>([0]);
  private readonly source = computed(() => this.session.chat.presentedItems().find(item => item.id === this.itemId())?.textSource);
  protected readonly data = resource({
    params: () => {
      const target = this.session.connected(), itemId = this.itemId(), textSource = this.source(), offset = this.offsets().at(-1)!;
      return target ? { target, itemId, offset, textSource } : undefined;
    },
    loader: ({ params, abortSignal }) => this.session.read(params.target, abortSignal, input =>
      this.session.client.content(input.scopeId, { ...input, itemId: params.itemId, part: 'text', offset: params.offset, textSource: params.textSource })),
  });

  protected page(offset: number | null): void {
    this.offsets.update(all => offset === null ? all.slice(0, -1) : [...all, offset]);
  }
}
