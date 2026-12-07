import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { FoldComponent, StatusGlyphComponent, TickerComponent, TooltipDirective } from '../../ui';
import { ListPresence } from '../../ui/motion/list-presence';
import { SessionRowComponent } from '../../tasks/outline/session-row.component';
import { LeadMarkComponent } from '../lead-mark.component';
import { describeAge, formatAge, needsYouContext, needsYouTitle, type NeedsYouItem } from './needs-you';

type ListEntry =
  | { readonly kind: 'heading'; readonly key: 'heading'; readonly count: number }
  | { readonly kind: 'item'; readonly key: string; readonly item: NeedsYouItem; readonly visible: boolean }
  | { readonly kind: 'more'; readonly key: 'more'; readonly hidden: number };

/**
 * Needs you: everything waiting on you, across leads and your own tasks, in
 * one list, oldest first. These are the only tinted rows in the sidebar.
 * Three show, then “Show N more”. Rows fold out when answered; focus moves to
 * the next row, or the heading, never to <body>.
 */
@Component({
  selector: 'ex-needs-you-list',
  imports: [FoldComponent, StatusGlyphComponent, TickerComponent, TooltipDirective, SessionRowComponent, LeadMarkComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './needs-you-list.component.html',
  styleUrl: './needs-you-list.component.css',
})
export class NeedsYouListComponent {
  /** From `mergeNeedsYou`: stable keys, oldest first. */
  readonly items = input<readonly NeedsYouItem[]>([]);
  readonly selectedKey = input<string | null>(null);
  readonly now = input<number>(Date.now());
  /** Rows shown before “Show N more”. */
  readonly cap = input(3);
  readonly selected = output<NeedsYouItem>();
  /**
   * The focused row left and the list emptied with it: the owner moves focus
   * to the next sidebar section so it never falls to <body>.
   */
  readonly focusExit = output<void>();

  protected readonly expanded = signal(false);
  protected readonly entries = computed<readonly ListEntry[]>(() => {
    const items = this.items();
    if (!items.length) return [];
    const cap = this.cap();
    const selected = this.selectedKey();
    const entries: ListEntry[] = [{ kind: 'heading', key: 'heading', count: items.length }];
    items.forEach((item, index) => entries.push({
      kind: 'item',
      key: item.key,
      item,
      // A selected item past the cap is revealed in place.
      visible: this.expanded() || index < cap || item.key === selected,
    }));
    const hidden = this.expanded() ? 0 : items.filter((item, index) => index >= cap && item.key !== selected).length;
    if (items.length > cap) entries.push({ kind: 'more', key: 'more', hidden });
    return entries;
  });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly presence = new ListPresence(this.entries, entry => entry.key, this.host, inject(DestroyRef));

  /** The row that held focus, so a row folding out can hand focus on. */
  private focusedKey: string | null = null;
  private focusedIndex = -1;

  constructor() {
    afterRenderEffect(() => {
      const items = this.items();
      const key = this.focusedKey;
      if (!key || items.some(item => item.key === key)) return;
      const active = this.host.ownerDocument.activeElement;
      // Only repair focus that was lost with the row (or still sits in the leaving row).
      if (active && active !== this.host.ownerDocument.body && !this.host.querySelector(`[data-needs-you-key="${CSS.escape(key)}"]`)?.contains(active)) return;
      const next = items[Math.min(this.focusedIndex, items.length - 1)];
      this.focusedKey = null;
      const target = next
        ? this.host.querySelector<HTMLElement>(`[data-needs-you-key="${CSS.escape(next.key)}"] button`)
        : this.host.querySelector<HTMLElement>('h3');
      if (target && items.length) target.focus();
      else this.focusExit.emit();
    });
  }

  protected title(item: NeedsYouItem): string { return needsYouTitle(item); }
  protected context(item: NeedsYouItem): string { return needsYouContext(item); }
  protected age(item: NeedsYouItem): string { return formatAge(item.since, this.now()); }

  protected label(item: NeedsYouItem): string {
    const kind = item.kind === 'decision' ? 'Decision' : item.kind === 'stuck' ? 'Lead stopped' : 'Needs your answer';
    return `${kind}: ${needsYouTitle(item)}. ${needsYouContext(item)}. ${describeAge(item.since, this.now())}`;
  }

  protected tracked(item: NeedsYouItem): void {
    this.focusedKey = item.key;
    this.focusedIndex = this.items().findIndex(candidate => candidate.key === item.key);
  }

  /** Focus leaving the list for another control ends the hand-on duty. */
  protected focusOut(event: FocusEvent): void {
    const next = event.relatedTarget;
    if (next instanceof Node && !this.host.contains(next)) this.focusedKey = null;
  }

  protected activate(item: NeedsYouItem): void { this.selected.emit(item); }
}
