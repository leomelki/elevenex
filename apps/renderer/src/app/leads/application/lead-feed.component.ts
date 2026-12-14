import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, TemplateRef, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import type { LeadMessage, LeadMessageView } from '@elevenex/shared';
import { IconComponent } from '../../ui';
import { LeadFeedPaneComponent, type MessageCardContext } from './lead-feed-pane.component';
import { LeadFeedStore, type LocalMessage } from './lead-feed.store';
import { LeadsWorkspace } from './leads-workspace';

@Component({
  selector: 'ex-lead-feed',
  imports: [LeadFeedPaneComponent, IconComponent],
  templateUrl: './lead-feed.component.html',
  styleUrl: './lead-feed.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'escape($event)' },
})
export class LeadFeedComponent {
  readonly leadId = input.required<number>();
  readonly active = input.required<boolean>();
  readonly cards = input.required<TemplateRef<MessageCardContext>>();
  readonly activityRequested = output<LeadMessage>();
  readonly taskRequested = output<string>();
  protected readonly feed = inject(LeadFeedStore);
  protected readonly model = inject(LeadsWorkspace);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly mainPane = viewChild<LeadFeedPaneComponent>('mainPane');
  private readonly threadPane = viewChild<LeadFeedPaneComponent>('threadPane');
  // An outbox shortcut has no reply button to return to. A restored thread
  // can locate its original button by message ID after it remounts.
  private trigger?: HTMLElement | null;
  private frame = 0;
  protected readonly view = computed(() => this.feed.list()?.target.view ?? 'main');
  protected readonly compact = signal(false);
  protected readonly showRootStatus = computed(() => {
    const rootId = this.feed.thread()?.target.rootId;
    return this.compact() || this.view() !== 'main' ||
      !this.feed.list()?.page()?.messages.some(message => message.id === rootId);
  });
  protected readonly otherIssue = computed(() => {
    const pane = this.feed.thread() ?? this.feed.list();
    return this.feed.issues().find(({ input }) => pane?.target.view === 'threads' ||
      pane?.target.rootId !== input.rootId || (pane?.target.view === 'side') !== !!input.side);
  });

  constructor() {
    effect(() => {
      const leadId = this.leadId(), view = this.model.leads.viewing();
      if (view?.kind !== 'lead' || view.leadId !== leadId) return;
      untracked(() => {
        this.trigger = undefined;
        cancelAnimationFrame(this.frame);
        this.feed.enter(leadId, view.destination);
      });
    });
    effect(() => this.feed.active.set(this.active()));
    const resize = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      if (!width) return;
      this.compact.set(width < 820);
      if (this.compact() && this.feed.thread() && this.root.querySelector('.main-pane')?.contains(document.activeElement))
        this.focusSoon(() => this.threadPane()?.focusComposer());
    });
    resize.observe(this.root);
    inject(DestroyRef).onDestroy(() => {
      resize.disconnect();
      cancelAnimationFrame(this.frame);
      this.feed.detach();
    });
  }

  private focusSoon(action: () => void): void {
    cancelAnimationFrame(this.frame);
    const pane = this.feed.thread() ?? this.feed.list();
    this.frame = requestAnimationFrame(() => {
      if (this.active() && pane === (this.feed.thread() ?? this.feed.list()) && !this.root.closest('[inert]')) action();
    });
  }

  protected select(view: LeadMessageView): void {
    if (view === this.view()) { if (this.feed.thread()) this.close(); return; }
    this.feed.open({ leadId: this.leadId(), view });
    this.trigger = undefined;
  }

  protected open(message: LeadMessage): void {
    if (message.leadId !== this.leadId() || message.rootId !== null) return;
    this.trigger = this.root.querySelector<HTMLElement>('[data-reply="' + message.id + '"], button[data-message="' + message.id + '"]') ?? undefined;
    this.feed.open({ leadId: this.leadId(), rootId: message.id, view: message.side ? 'side' : 'main' });
    this.focusSoon(() => this.threadPane()?.focusComposer());
  }

  protected showIssue(item: LocalMessage): void {
    const { leadId, rootId, side } = item.input;
    if (leadId !== this.leadId()) return;
    const view = side ? 'side' : 'main';
    this.feed.open({ leadId, view });
    if (rootId) this.feed.open({ leadId, view, rootId });
    this.trigger = null;
    this.focusSoon(() => this.focusComposer());
  }

  protected escape(event: Event): void {
    if (event.defaultPrevented || !this.feed.thread() || (event instanceof KeyboardEvent && event.isComposing)) return;
    event.preventDefault();
    event.stopPropagation();
    this.close();
  }

  protected close(): void {
    const id = this.feed.thread()?.target.rootId;
    this.feed.thread.set(null);
    this.focusSoon(() => {
      const origin = this.trigger === null || this.trigger?.isConnected ? this.trigger :
        this.root.querySelector<HTMLElement>(`.main-pane [data-reply="${id}"], .main-pane button[data-message="${id}"]`);
      if (origin) origin.focus({ preventScroll: true });
      else this.mainPane()?.focusComposer();
    });
  }

  focusComposer(): void {
    (this.threadPane() ?? this.mainPane())?.focusComposer();
  }

  revealMainCard(card: HTMLElement): boolean {
    if (!this.compact() || !this.feed.thread() || !this.root.querySelector('.main-pane')?.contains(card)) return false;
    this.feed.thread.set(null);
    return true;
  }

  stageNote(text: string): void {
    this.select('main');
    this.feed.thread.set(null);
    const target = { leadId: this.leadId(), view: 'main' } as const;
    this.feed.edit(target, [this.feed.draft(target), text].filter(Boolean).join('\n\n'));
    this.focusSoon(() => this.mainPane()?.focusComposer());
  }
}
