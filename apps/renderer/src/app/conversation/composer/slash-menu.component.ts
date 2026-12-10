import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, output, viewChildren, type ElementRef } from '@angular/core';
import type { SessionChatSlashItem } from '@elevenex/shared';

@Component({
  selector: 'ex-slash-menu',
  templateUrl: './slash-menu.component.html',
  styleUrls: ['./mention-menu.component.css', './slash-menu.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SlashMenuComponent {
  readonly query = input('');
  readonly items = input<readonly SessionChatSlashItem[]>([]);
  readonly status = input('');
  readonly selected = output<SessionChatSlashItem>();
  readonly listId = `slash-${crypto.randomUUID()}`;
  readonly matches = computed(() => {
    const query = this.query().toLowerCase();
    const items = this.items();
    const starts = items.filter(item => item.label.slice(1).toLowerCase().startsWith(query));
    const others = query ? items.filter(item =>
      !item.label.slice(1).toLowerCase().startsWith(query) &&
      `${item.label} ${item.description}`.toLowerCase().includes(query)) : [];
    return [...starts, ...others].slice(0, 40);
  });
  readonly highlighted = linkedSignal({ source: this.matches, computation: () => 0 });
  readonly activeOptionId = computed(() => this.matches().length ? `${this.listId}-${this.highlighted()}` : null);
  private readonly options = viewChildren<ElementRef<HTMLButtonElement>>('option');

  onKey(event: KeyboardEvent): void {
    const count = this.matches().length;
    if (!count) return;
    const index = this.highlighted();
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      const selected = this.matches()[index];
      if (selected) this.selected.emit(selected);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = (index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
      this.highlighted.set(next);
      this.options()[next]?.nativeElement.scrollIntoView?.({ block: 'nearest' });
    }
  }
}
