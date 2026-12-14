import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, TemplateRef, afterRenderEffect, computed, inject, input, output, signal, viewChild } from '@angular/core';
import type { LeadMessage, LeadMessageDelivery } from '@elevenex/shared';
import { excerpt, LeadPublicContent } from './lead-public-content';
import { ComposerComponent, MarkdownComponent } from '../../conversation';
import { ButtonComponent, IconComponent, IconButtonComponent, SkeletonComponent } from '../../ui';
import { LeadMarkComponent } from '../lead-mark.component';
import { LeadDeliveryComponent } from './lead-delivery.component';
import { FeedWindow, LeadFeedStore } from './lead-feed.store';
import { LeadsWorkspace } from './leads-workspace';

const deliveryLabels: Record<LeadMessageDelivery, string> = {
  queued: 'Message saved', dispatching: 'Sending', accepted: 'Received', completed: 'Sent',
  failed: 'Failed', unconfirmed: 'Unconfirmed',
};

export function messageCards(message: LeadMessage) {
  const cards = message.cards;
  const decisionIds = new Set(cards?.leadDecisionIds);
  if (cards?.leadPlan?.decisionId) decisionIds.add(cards.leadPlan.decisionId);
  return { id: String(message.id), lead: { decisionIds: [...decisionIds],
    plan: cards?.leadPlan, goal: cards?.leadGoal, handoff: cards?.leadHandoff, continuation: cards?.leadContinuation } };
}

export interface MessageCardContext { $implicit: ReturnType<typeof messageCards> & { isNew: boolean } }

/** One independently scrollable list with its own writing surface. */
@Component({
  selector: 'ex-lead-feed-pane',
  imports: [DatePipe, NgTemplateOutlet, ComposerComponent, MarkdownComponent, ButtonComponent, IconButtonComponent,
    IconComponent, SkeletonComponent, LeadMarkComponent, LeadDeliveryComponent],
  templateUrl: './lead-feed-pane.component.html',
  styleUrl: './lead-feed-pane.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:focus)': 'checkVisibility()', '(document:visibilitychange)': 'checkVisibility()',
    '(focusin)': 'rememberFocus($event)', '(focusout)': 'rememberSelection($event)',
    '(input)': 'rememberSelection($event)', '(select)': 'rememberSelection($event)',
    '(keyup)': 'rememberSelection($event)', '(pointerup)': 'rememberSelection($event)',
  },
})
export class LeadFeedPaneComponent {
  readonly lane = input.required<FeedWindow>();
  readonly cards = input.required<TemplateRef<MessageCardContext>>();
  readonly reply = output<LeadMessage>();
  readonly back = output<void>();
  readonly showRootStatus = input(false);
  readonly activityRequested = output<LeadMessage>();
  readonly taskRequested = output<string>();
  protected readonly feed = inject(LeadFeedStore);
  protected readonly model = inject(LeadsWorkspace);
  private readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport');
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly composer = viewChild(ComposerComponent);
  private readonly destroy = inject(DestroyRef);
  protected readonly target = computed(() => this.lane().target);
  protected readonly side = computed(() => this.target().view === 'side');
  protected readonly index = computed(() => this.target().view === 'threads' && !this.target().rootId);
  protected readonly closed = computed(() => this.model.leads.selectedLead()?.state === 'closed');
  protected readonly provider = computed(() => this.model.leads.selectedDetail()?.leadAgent.provider);
  protected readonly sideReason = computed(() => {
    if (!this.side() || this.feed.summary()?.sideAvailable !== false) return '';
    const state = this.model.leads.selectedLead()?.state;
    if (state === 'paused') return 'Resume this lead to ask side questions.';
    if (state === 'closed') return 'This lead is closed.';
    if (this.provider() === 'codex') return 'To enable side questions, select a Codex model available to your API project. Set a dedicated OpenAI API key in ELEVENEX_SIDE_OPENAI_API_KEY on the backend and restart it.';
    if (this.provider() === 'claude') return 'To enable side questions, sign in to Claude Code locally as the backend user without credential, gateway or cloud provider overrides.';
    return 'This provider can’t answer questions in isolation. Use a Claude lead with local sign-in or a Codex lead with an explicit model and dedicated backend API key.';
  });
  protected readonly title = computed(() => this.target().rootId ? this.side() ? 'Side thread' : 'Thread'
    : this.index() ? 'Threads' : this.side() ? 'Side questions' : 'Conversation');
  protected readonly label = computed(() => this.target().rootId ? this.side() ? 'Ask a follow-up' : 'Reply in thread'
    : this.side() ? 'Ask a side question' : 'Message the lead');
  protected readonly local = computed(() => this.index() ? [] : this.feed.pending(this.target()));
  protected readonly draft = computed(() => this.feed.draft(this.target()));
  protected readonly blocked = computed(() => !this.feed.canSend(this.lane()) || this.draft().length > 16000 || this.feed.full());
  protected readonly messages = computed(() => {
    const page = this.lane().page();
    if (!page) return [];
    const items = this.index() ? [...page.messages].reverse().sort((a, b) =>
      Number(!!b.unreadCount) - Number(!!a.unreadCount)) : page.messages;
    const sources = new Map(items.map(item => [item.id, item]));
    if (page.root) sources.set(page.root.id, page.root);
    return items.map(message => {
      const response = message.response;
      const source = response && message.author === 'lead' ? sources.get(response.sourceMessageId) : undefined;
      const task = response?.taskId ? this.model.leads.selectedDetail()?.entries.find(entry =>
        entry.taskId === response.taskId && entry.agentSessionId && entry.stage !== 'released') : undefined;
      return {
        message, title: this.index() ? excerpt(message.text) : '',
        source: source && !source.side && source.author === 'user' ? excerpt(source.text) : '',
        task, preview: excerpt(message.lastReplyPreview ?? ''),
        cards: { $implicit: { ...messageCards(message), isNew: this.lane().liveIds().has(message.id) } },
      };
    });
  });
  protected readonly delivery = deliveryLabels;
  protected readonly content = new LeadPublicContent(() => this.target().leadId, () => this.feed.active());
  protected readonly away = signal(false);
  protected readonly fresh = signal(false);
  private follow = true;
  private firstVisible?: { node: Element; top: number };
  private readonly visibility = signal(0);
  private readonly visible = signal(false);
  private restored?: FeedWindow;
  private alignedTop?: number;
  private focusOrigin: Element | null = null;

  constructor() {
    // The shell can make a fully mounted pane inert during wide tool takeover.
    afterRenderEffect(onCleanup => {
      const viewport = this.viewport().nativeElement;
      const observer = new IntersectionObserver(entries => this.visible.set(!!entries.at(-1)?.isIntersecting));
      observer.observe(viewport);
      const shell = viewport.closest('main');
      const mutation = new MutationObserver(() => this.checkVisibility());
      if (shell) mutation.observe(shell, { attributes: true, attributeFilter: ['inert', 'hidden'] });
      const resize = new ResizeObserver(() => {
        const lane = this.lane();
        if (this.restored === lane && viewport.clientHeight && this.feed.active()) {
          if (this.follow && !this.index() && !lane.historical()) viewport.scrollTop = viewport.scrollHeight;
          else this.alignAnchor(lane, viewport);
        }
        this.checkVisibility();
      });
      resize.observe(viewport);
      if (viewport.firstElementChild) resize.observe(viewport.firstElementChild);
      onCleanup(() => { observer.disconnect(); mutation.disconnect(); resize.disconnect(); });
    });
    let last: number | undefined, previous: FeedWindow | undefined, active = false;
    afterRenderEffect(() => {
      const lane = this.lane(), tail = lane.page()?.messages.at(-1)?.id;
      const viewport = this.viewport().nativeElement;
      this.local();
      const entered = this.feed.active() && (!active || previous !== lane);
      active = this.feed.active();
      if (entered) this.focusOrigin = document.activeElement;
      if (previous !== lane) {
        this.follow = !lane.position.anchor && lane.jump === undefined;
        this.alignedTop = undefined;
        this.firstVisible = undefined;
        last = undefined;
        previous = lane;
        this.fresh.set(false);
        this.content.reset();
        viewport.scrollTop = 0;
      }
      this.visibility();
      if (!active || !viewport.clientHeight || viewport.closest('[inert], [hidden]')) return;
      if (this.restored !== lane || entered) {
        if (!lane.page()) return;
        this.restored = lane;
        this.restore(lane, viewport);
      } else if (this.firstVisible?.node.isConnected) {
        viewport.scrollTop += this.firstVisible.node.getBoundingClientRect().top - this.firstVisible.top;
        this.alignedTop = undefined;
        this.firstVisible = undefined;
      } else if (this.follow && !this.index() && !lane.historical()) {
        viewport.scrollTop = viewport.scrollHeight;
      } else {
        this.alignAnchor(lane, viewport);
        if (last && tail && tail > last && !this.index()) this.fresh.set(true);
      }
      last = tail;
      this.scrolled();
    });
    afterRenderEffect(() => {
      this.visibility();
      const lane = this.lane(), viewport = this.viewport().nativeElement;
      if (lane.page() && this.restored === lane && this.visible() && this.feed.active() && !this.away() && viewport.clientHeight > 0 &&
          !document.hidden && document.hasFocus() && !viewport.closest('[inert], [hidden]')) {
        void this.feed.markRead(lane);
      }
    });
  }

  protected rememberSelection(event: Event): void {
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement) || field !== this.composer()?.textarea()?.nativeElement) return;
    this.lane().position.selection = { start: field.selectionStart, end: field.selectionEnd, scroll: field.scrollTop };
  }

  protected rememberFocus(event: FocusEvent): void {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const id = Number(target.closest<HTMLElement>('[data-message]')?.dataset['message']);
    this.feed.focus(this.lane(), target instanceof HTMLTextAreaElement ? 'editor' :
      target.hasAttribute('data-reply') ? 'reply' : id ? 'message' : 'viewport', id || undefined);
  }

  // The tool panel can still be resizing when messages arrive. Keep the same
  // row at the same offset as its predecessors rewrap, even across a split.
  private alignAnchor(lane: FeedWindow, viewport: HTMLElement): HTMLElement | null {
    const anchor = lane.position.anchor, id = lane.jump ?? anchor?.id;
    const row = id ? viewport.querySelector<HTMLElement>(`[data-message="${id}"]`) : null;
    if (row) {
      viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - (anchor?.offset ?? 0);
      if (anchor) this.alignedTop = viewport.scrollTop;
    }
    return row;
  }

  private restore(lane: FeedWindow, viewport: HTMLElement): void {
    const { anchor, focus, focusId, selection } = lane.position;
    const jump = lane.jump, row = this.alignAnchor(lane, viewport);
    if (!row && anchor) this.content.notice.set('Your earlier reading position is unavailable.');
    else if (!row && !this.index()) viewport.scrollTop = viewport.scrollHeight;
    lane.jump = undefined;
    const field = this.composer()?.textarea()?.nativeElement;
    if (field && selection && field.value === this.draft()) {
      field.setSelectionRange(selection.start, selection.end);
      field.scrollTop = selection.scroll;
    }
    // A delayed page must not take focus back from a new interaction.
    if (document.activeElement !== this.focusOrigin && document.activeElement !== document.body) return;
    if (jump !== undefined) row?.focus({ preventScroll: true });
    else if (focus === 'editor') this.focusComposer();
    else if (focus) {
      const selector = focus === 'reply' ? '[data-reply]' : '[data-message]';
      const target = focusId ? viewport.querySelector<HTMLElement>(`[data-message="${focusId}"]`) : null;
      const control = target?.matches(selector) ? target : target?.querySelector<HTMLElement>(selector);
      (control ?? viewport).focus({ preventScroll: true });
    }
  }

  focusComposer(): void {
    const composer = this.composer();
    if (composer && !this.sideReason()) composer.focusEditor();
    else this.viewport().nativeElement.focus({ preventScroll: true });
  }
  protected checkVisibility(): void { this.visibility.update(value => value + 1); }

  protected scrolled(): void {
    const viewport = this.viewport().nativeElement;
    const lane = this.lane(), page = lane.page();
    if (!viewport.clientHeight || this.restored !== lane || !page || !this.feed.active()) return;
    // A scroll event for our own adjustment can arrive a frame later, after
    // another reflow. Sampling that event would replace the user's anchor.
    if (lane.position.anchor && viewport.scrollTop === this.alignedTop) {
      this.away.set(true);
      return;
    }
    this.alignedTop = undefined;
    this.follow = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 12;
    this.away.set(!this.follow);
    if (this.follow) this.fresh.set(false);
    if (this.follow && !lane.historical() && !this.index()) {
      lane.position.anchor = undefined;
      return;
    }
    const top = viewport.getBoundingClientRect().top;
    const first = [...viewport.querySelectorAll<HTMLElement>('[data-message]')].find(row => row.getBoundingClientRect().bottom > top);
    const tail = page.messages.at(-1), cursor = this.index() ? tail?.lastReplyId : tail?.id;
    if (first) lane.position.anchor = {
      id: Number(first.dataset['message']), offset: first.getBoundingClientRect().top - top,
      count: page.messages.length, before: cursor && cursor < Number.MAX_SAFE_INTEGER ? cursor + 1 : undefined,
      live: !lane.historical() && !this.index(),
    };
  }

  protected earlier(): void {
    const viewport = this.viewport().nativeElement, lane = this.lane();
    const node = viewport.querySelector('[data-message]');
    if (node && !this.index()) this.firstVisible = { node, top: node.getBoundingClientRect().top };
    this.follow = false;
    viewport.focus({ preventScroll: true });
    void this.feed.load(lane, true);
  }

  protected latest(): void {
    const viewport = this.viewport().nativeElement;
    this.alignedTop = undefined;
    this.follow = true;
    viewport.focus({ preventScroll: true });
    if (this.lane().historical() || this.lane().error()) void this.feed.load(this.lane(), false, true);
    else { viewport.scrollTop = viewport.scrollHeight; this.scrolled(); }
  }

  /** A result links to one public request in this thread. Outside the loaded
   * window use the same verified message jump as Overview. */
  protected showSource(result: LeadMessage): void {
    const lane = this.lane(), page = lane.page(), rootId = lane.target.rootId;
    const id = result.response?.sourceMessageId;
    if (!id || result.rootId !== (rootId ?? null) || result.side || result.author !== 'lead' ||
        !this.feed.active() || !page?.messages.includes(result) || !this.model.leads.scopeId() ||
        lane.pageScope() !== this.model.leads.scopeId() || result.leadId !== this.model.leads.selectedLeadId()) return;
    const source = page.messages.find(item => item.id === id);
    if (!source) {
      this.model.leads.open('lead', { leadId: result.leadId, destination: { rootId, messageId: id, resultMessageId: result.id } });
      return;
    }
    if (source.side || source.author !== 'user' || source.leadId !== result.leadId ||
        (source.response?.resultMessageId !== undefined && source.response.resultMessageId !== result.id)) return;
    const row = this.viewport().nativeElement.querySelector<HTMLElement>('[data-message="' + id + '"]');
    if (!row) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }

  protected submit(text: string): void {
    if (!this.feed.send(this.lane(), text, message => {
      if (!this.destroy.destroyed && this.element.contains(document.activeElement))
        this.reply.emit(message);
    })) return;
    this.composer()?.writeDraft('');
    this.follow = true;
    if (this.lane().historical()) void this.feed.load(this.lane(), false, true);
  }
}
