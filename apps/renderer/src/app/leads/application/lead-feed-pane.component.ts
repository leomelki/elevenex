import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, TemplateRef, afterRenderEffect, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { parseTaskArtefactLink, type LeadMessage, type LeadMessageDelivery } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { ComposerComponent, MarkdownComponent } from '../../conversation';
import { ButtonComponent, IconComponent, IconButtonComponent, SkeletonComponent } from '../../ui';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadMarkComponent } from '../lead-mark.component';
import { FeedWindow, LeadFeedStore } from './lead-feed.store';
import { LeadsWorkspace } from './leads-workspace';

const deliveryLabels: Record<LeadMessageDelivery, string> = {
  queued: 'Queued', dispatching: 'Sending', accepted: 'Working', completed: 'Sent',
  failed: 'Failed', unconfirmed: 'Unconfirmed',
};

// Summaries are native buttons. Keep link labels without nesting interactive Markdown inside them.
function excerpt(text: string): string {
  return text.slice(0, 500).replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[\s#>]+/, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
}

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
    IconComponent, SkeletonComponent, LeadMarkComponent],
  templateUrl: './lead-feed-pane.component.html',
  styleUrl: './lead-feed-pane.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(window:focus)': 'checkVisibility()', '(document:visibilitychange)': 'checkVisibility()' },
})
export class LeadFeedPaneComponent {
  readonly lane = input.required<FeedWindow>();
  readonly cards = input.required<TemplateRef<MessageCardContext>>();
  readonly reply = output<LeadMessage>();
  readonly back = output<void>();
  protected readonly feed = inject(LeadFeedStore);
  protected readonly model = inject(LeadsWorkspace);
  private readonly workspace = inject(WorkspaceStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly tools = inject(PanelToolIntents);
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
  protected readonly messages = computed(() => {
    const page = this.lane().page();
    if (!page) return [];
    const items = this.index() ? [...page.messages].reverse().sort((a, b) =>
      Number(!!b.unreadCount) - Number(!!a.unreadCount)) : page.messages;
    return items.map(message => ({ message, title: this.index() ? excerpt(message.text) : '',
      preview: excerpt(message.lastReplyPreview ?? ''), cards: { $implicit: { ...messageCards(message),
      isNew: this.lane().liveIds().has(message.id) } } }));
  });
  protected readonly delivery = deliveryLabels;
  protected readonly copied = signal<string | null>(null);
  protected readonly notice = signal('');
  protected readonly away = signal(false);
  protected readonly fresh = signal(false);
  private copyTimer?: ReturnType<typeof setTimeout>;
  private follow = true;
  private firstVisible?: { node: Element; top: number };
  private readonly visibility = signal(0);

  constructor() {
    // The shell can make a fully mounted pane inert during wide tool takeover.
    afterRenderEffect(onCleanup => {
      const viewport = this.viewport().nativeElement;
      const observer = new IntersectionObserver(() => this.checkVisibility());
      observer.observe(viewport);
      const shell = viewport.closest('main');
      const mutation = new MutationObserver(() => this.checkVisibility());
      if (shell) mutation.observe(shell, { attributes: true, attributeFilter: ['inert', 'hidden'] });
      const resize = new ResizeObserver(() => {
        if (this.follow && !this.index() && viewport.clientHeight) viewport.scrollTop = viewport.scrollHeight;
        this.checkVisibility();
      });
      resize.observe(viewport);
      onCleanup(() => { observer.disconnect(); mutation.disconnect(); resize.disconnect(); });
    });
    let last: number | undefined, previous: FeedWindow | undefined;
    afterRenderEffect(() => {
      const lane = this.lane(), tail = lane.page()?.messages.at(-1)?.id;
      const viewport = this.viewport().nativeElement;
      this.local();
      if (previous !== lane) {
        this.follow = true;
        last = undefined;
        previous = lane;
        this.fresh.set(false);
        this.notice.set('');
        viewport.scrollTop = 0;
      }
      if (this.firstVisible?.node.isConnected) {
        viewport.scrollTop += this.firstVisible.node.getBoundingClientRect().top - this.firstVisible.top;
        this.firstVisible = undefined;
      } else if (this.follow && !this.index() && !lane.historical()) {
        viewport.scrollTop = viewport.scrollHeight;
      } else if (last && tail && tail > last && !this.index()) this.fresh.set(true);
      last = tail;
      this.scrolled();
    });
    afterRenderEffect(() => {
      this.visibility();
      const lane = this.lane(), viewport = this.viewport().nativeElement;
      if (lane.page() && this.feed.active() && !this.away() && viewport.clientHeight > 0 &&
          !document.hidden && document.hasFocus() && !viewport.closest('[inert], [hidden]')) {
        void this.feed.markRead(lane);
      }
    });
    this.destroy.onDestroy(() => clearTimeout(this.copyTimer));
  }

  focusComposer(): void {
    const composer = this.composer();
    if (composer && !this.sideReason()) composer.focusEditor();
    else this.viewport().nativeElement.focus({ preventScroll: true });
  }
  protected checkVisibility(): void { this.visibility.update(value => value + 1); }

  protected scrolled(): void {
    const viewport = this.viewport().nativeElement;
    if (!viewport.clientHeight) return;
    this.follow = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 12;
    this.away.set(!this.follow);
    if (this.follow) this.fresh.set(false);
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
    this.follow = true;
    viewport.focus({ preventScroll: true });
    if (this.lane().historical()) void this.feed.load(this.lane(), false, true);
    else { viewport.scrollTop = viewport.scrollHeight; this.scrolled(); }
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

  protected async copy(text: string): Promise<void> {
    const lane = this.lane();
    try {
      await this.bridge.writeClipboardText(text);
      if (lane !== this.lane() || this.destroy.destroyed) return;
      this.copied.set(text);
      this.notice.set('Copied');
      clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => { this.copied.set(null); this.notice.set(''); }, 1800);
    } catch { if (lane === this.lane()) this.notice.set('Could not copy this text.'); }
  }

  protected openLink(value: string): void {
    const address = parseTaskArtefactLink(value), detail = this.model.leads.selectedDetail(), scope = this.model.leads.scopeId();
    if (address) {
      if (scope && this.feed.active() && this.workspace.taskArtefactsAvailable() && detail?.id === this.target().leadId &&
        (address.taskId === detail.checkoutWorkspaceId || detail.entries.some(entry => entry.taskId === address.taskId))) {
        this.tools.openArtefact(scope, address);
      } else this.notice.set('Open the task that published this artefact on its machine.');
      return;
    }
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
        window.open(url.href, '_blank', 'noopener,noreferrer');
        return;
      }
    } catch { /* Relative file and page references need a task context. */ }
    this.notice.set('Open the original task to view this link.');
  }
}
