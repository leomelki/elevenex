import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, signal, viewChild } from '@angular/core';
import type { LeadCard } from '@elevenex/shared';
import { MarkdownInlineComponent, parseInline } from '../../conversation';
import { PHASE_LABELS, unread } from '../../leads/goal-view';
import { GoalRingComponent } from '../../leads/goal-ring.component';
import { IconComponent, StatusGlyphComponent } from '../../ui';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { DeskRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { ThreadDirectory } from '../threads/thread-directory';
import { ThreadRowComponent } from '../threads/thread-row.component';
import { injectDesk } from './desk-session';
import { DeskLeadComponent } from './desk-lead.component';

@Component({
  selector: 'ex-phone-desk',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, PhoneMarkComponent, ThreadRowComponent, DeskLeadComponent, IconComponent, StatusGlyphComponent, GoalRingComponent, MarkdownInlineComponent],
  templateUrl: './desk.component.html',
  styleUrl: './desk.component.css',
})
export class DeskComponent {
  readonly route = input.required<DeskRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly nav = this.hub.nav;
  protected readonly leads = this.hub.leads;
  protected readonly desk = injectDesk();
  protected readonly threads = inject(ThreadDirectory);
  protected readonly labels = PHASE_LABELS;
  protected readonly limit = this.desk.limit;
  protected readonly undoing = signal(false);
  private readonly page = viewChild(PhonePageComponent);
  protected readonly notice = computed(() => this.desk.notices().find(row => row.scope === this.hub.scope() || row.kind === 'unknown'));
  protected readonly receiptFocused = linkedSignal({ source: this.notice, computation: () => false });

  // Keep the first question under the same finger while other projects report in.
  protected readonly questions = linkedSignal<readonly LeadCard[], readonly LeadCard[]>({
    source: this.leads.questions,
    computation: (next, previous) => {
      const rank = new Map(previous?.value.map((card, i) => [card.question!.id, i]));
      return [...next].sort((a, b) => (rank.get(a.question!.id) ?? Infinity) - (rank.get(b.question!.id) ?? Infinity));
    },
  });
  protected readonly replies = computed(() => this.leads.replies().filter(({ talk }) => unread(talk)));
  protected readonly visibleReplies = computed(() => this.replies().slice(0, this.desk.replyLimit())
    .map(row => ({ ...row, preview: parseInline((row.talk.reply || row.talk.text).slice(0, 320)) })));
  protected readonly held = computed(() => this.leads.replies().filter(({ talk }) => talk.held && !unread(talk)));
  protected readonly concerns = computed(() => {
    const queues = new Set(this.held().map(row => row.card.task));
    return this.leads.concerns().filter(card => !queues.has(card.task));
  });
  protected readonly ready = computed(() => this.leads.cards().filter(card => this.leads.summary(card).phase === 'ready'));
  protected readonly later = computed(() => this.leads.cards().filter(card => card.question?.deferred && !card.paused));
  protected readonly others = computed(() => {
    const pinned = new Set([
      ...this.questions(), ...this.concerns(), ...this.ready(), ...this.later(),
      ...this.held().map(row => row.card), ...this.replies().map(row => row.card),
    ].map(card => card.task));
    return this.leads.cards().filter(card => !pinned.has(card.task));
  });
  protected readonly threadsByState = computed(() => {
    const pinned = new Set(this.leads.requests().map(row => row.session));
    const owners = new Set<number>(), team = new Set<number>();
    for (const card of this.leads.cards()) {
      owners.add(card.session);
      team.add(card.session);
      for (const child of card.children) team.add(child.session);
      if (card.question || card.paused || card.stopped || card.talks?.length || card.closing) pinned.add(card.session);
    }
    const rows = this.threads.rows().filter(row => !pinned.has(row.session.id));
    return {
      attention: rows.filter(row => row.session.status === 'attention' || row.session.status === 'failed'),
      replies: rows.filter(row => row.session.status === 'review' && !owners.has(row.session.id)),
      working: rows.filter(row => (row.session.status === 'running' || row.session.status === 'queued') && !team.has(row.session.id)),
    };
  });
  protected readonly attention = computed(() => this.questions().length + this.leads.requests().length +
    this.concerns().length + this.held().length + this.threadsByState().attention.length);
  protected readonly otherRequests = computed(() => this.leads.moreRequests() || !!this.threads.waiting.next() ||
    this.leads.known() && !this.hub.store.loading() && this.hub.store.activity().attention > this.attention());
  protected readonly attentionCount = computed(() => this.otherRequests() ?
    Math.max(this.attention(), this.hub.store.activity().attention) : this.attention());
  protected readonly groups = computed(() => {
    const cards = this.others();
    return [
      { title: 'Under way', cards: cards.filter(row => !row.paused && !row.accepted), rows: this.threadsByState().working },
      { title: 'Paused', cards: cards.filter(row => row.paused), rows: [] },
      { title: 'Accepted', cards: cards.filter(row => row.accepted && !row.paused), rows: [] },
    ].filter(group => group.cards.length || group.rows.length);
  });
  protected readonly empty = computed(() => !this.attention() && !this.otherRequests() && !this.leads.cards().length &&
    !this.threadsByState().replies.length && !this.groups().length && !this.leads.closed().length);
  protected readonly moreWaiting = computed(() => [
    this.leads.requests(), this.questions(), this.concerns(), this.held(), this.threadsByState().attention,
  ].some(rows => rows.length > this.desk.requestLimit()));
  protected readonly moreReplies = computed(() => Math.max(this.replies().length, this.threadsByState().replies.length) > this.desk.replyLimit());
  protected readonly more = computed(() => [this.ready(), this.later(), this.threadsByState().working,
    ...this.groups().map(group => group.cards)].some(rows => rows.length > this.limit()));

  constructor() {
    effect(onCleanup => {
      const page = this.route();
      if (page !== this.nav.route() || this.undoing() || this.receiptFocused()) return;
      const notice = page.screen === 'lead' ? this.desk.notice({ task: page.taskId, session: page.sessionId }) : this.notice();
      if (notice?.kind !== 'ok' || this.desk.pending(notice.task)) return;
      // The action stays available under Manage while the engine permits Undo.
      const timer = setTimeout(() => this.desk.dismiss(notice), notice.undo ? 14_000 : 8_000);
      onCleanup(() => clearTimeout(timer));
    });
  }

  protected openQuestion(card: LeadCard): void {
    if (card.question) this.nav.open({ screen: 'lead', taskId: card.task, sessionId: card.session, question: card.question.id });
  }
  protected async undo(): Promise<void> {
    const notice = this.notice();
    if (!notice || this.undoing()) return;
    this.undoing.set(true);
    try { await this.desk.undo(notice); }
    finally { this.undoing.set(false); }
  }
  protected latest(): void {
    this.limit.set(5);
    this.desk.requestLimit.set(5);
    this.desk.replyLimit.set(5);
    this.page()?.jumpToTop();
    void this.leads.latest();
  }
}
