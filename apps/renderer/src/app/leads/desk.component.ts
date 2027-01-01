import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { LeadCard } from '@elevenex/shared';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, FlipDirective, IconComponent, KbdComponent, SkeletonComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { LeadAnswerComponent } from './lead-answer.component';
import { LeadReplyComponent } from './lead-reply.component';
import { DeskReplyComponent } from './desk-reply.component';
import { DoingLineComponent } from './doing-line.component';
import { GoalRingComponent } from './goal-ring.component';
import { PHASE_LABELS, unread, working } from './goal-view';
import { LiveClockComponent } from './live-clock.component';
import { LeadQuestionComponent } from './lead-question.component';
import { ArriveDirective } from './lead-travel';
import { LeadStore } from './lead.store';
import { count, listed, spelled, whyNow } from './lead-view';

/** The queue shows as marks up to here. The count beside it always has the total. */
const MARKS = 7;
/** Conversations to go on with while there is no goal. The sidebar has them all. */
const RECENT = 4;

/** What needs a person, in order; one question at full attention; or the quiet stretch until something does. */
@Component({
  selector: 'ex-desk',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './desk.component.html',
  styleUrls: ['./lead-scroll.css', './desk.component.css'],
  imports: [ArriveDirective, ButtonComponent, FlipDirective, IconComponent, KbdComponent, SkeletonComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent, LeadAnswerComponent, LeadReplyComponent, DeskReplyComponent, DoingLineComponent, GoalRingComponent, LiveClockComponent, LeadQuestionComponent],
  host: { '[style.--hue]': 'hue()' },
})
export class DeskComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly deskId = this.leads.workspace.deskQuestion;
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly why = whyNow;
  protected readonly phases = PHASE_LABELS;
  protected readonly busy = working;
  protected readonly replies = computed(() => this.leads.replies().filter(item => unread(item.talk)));
  protected readonly waiting = computed(() => this.leads.replies().filter(item => !unread(item.talk) && !item.talk.held));
  protected readonly deferred = computed(() => this.leads.cards().filter(card => card.question?.deferred));
  protected readonly position = computed(() => this.leads.questions().findIndex(card => card.question?.id === this.deskId()));
  protected readonly queue = computed(() => {
    const all = this.leads.questions(), start = Math.max(0, Math.min(this.position() - MARKS + 2, all.length - MARKS));
    return all.slice(start, start + MARKS);
  });
  /** Goals that need nothing. Those that do are above already. */
  protected readonly quiet = computed(() => {
    const asked = new Set([...this.leads.questions(), ...this.leads.concerns()].map(card => card.task));
    return this.leads.cards().filter(card => !asked.has(card.task));
  });
  protected readonly agents = computed(() => this.leads.cards().reduce((sum, card) => sum + this.leads.working(card), 0));
  protected readonly ready = computed(() => this.quiet().filter(card => ['ready', 'done'].includes(this.leads.summary(card).phase)));
  protected readonly results = computed(() => (['ready', 'done'] as const).map(phase => ({ phase, title: phase === 'ready' ? 'Ready' : 'Accepted', cards: this.ready().filter(card => this.leads.summary(card).phase === phase) }))
    .filter(part => part.cards.length));
  /** Where a goal works, once that is more than one repository. */
  protected where(card: LeadCard): string { return (card.repoNames?.length ?? 0) > 1 ? listed(card.repoNames!, 2) : ''; }
  protected readonly recent = computed(() => this.leads.workspace.tasks().flatMap(task => {
    const session = task.sessions.find(row => !row.local && row.kind !== 'native-agent');
    return session && !task.workspace ? [{ task, session }] : [];
  }).slice(0, RECENT));
  protected readonly going = computed(() => {
    const listed = new Set([...this.ready(), ...this.waiting().map(item => item.card)]);
    return this.quiet().filter(card => !listed.has(card) && !card.question?.deferred);
  });
  protected readonly atWork = computed(() => this.agents() ? count(this.agents(), 'agent') + ' at work' : '');
  protected readonly order = computed(() => [...this.leads.questions(), ...this.leads.concerns(), ...this.ready(), ...this.going()].map(c => c.task).join() +
    '/' + this.replies().map(t => t.talk.id).join() + '/' + this.waiting().map(t => t.talk.id).join());
  protected readonly headline = computed(() => {
    const waiting = this.leads.count(), ready = this.ready().filter(card => this.leads.summary(card).phase === 'ready').length;
    const replies = this.leads.unread();
    if (waiting) return spelled(waiting) + (waiting === 1 ? ' thing needs you' : ' things need you');
    if (replies) return spelled(replies) + (replies === 1 ? ' new reply' : ' new replies');
    if (ready) return spelled(ready) + (ready === 1 ? ' goal is ready' : ' goals are ready');
    return 'Nothing needs you';
  });
  protected readonly hue = computed(() => {
    const card = this.deskId() ? this.leads.current() : null;
    return card ? `var(--project-${this.leads.projectFor(card)?.hue ?? 'steel'})` : null;
  });

  constructor() {
    effect(() => {
      const workspace = this.leads.workspace;
      if (this.leads.blank() && !workspace.loading() && !workspace.offline() && !workspace.tasks().length) untracked(() => this.leads.offerStart());
    });
    this.leads.keys.pipe(takeUntilDestroyed()).subscribe(event => {
      const key = event.key.toLowerCase(), open = this.deskId();
      if (key === 'o' && open) { event.preventDefault(); const card = this.leads.current(); if (card) void this.leads.open(card); }
      else if (key === 'enter' && !open) {
        const first = this.root.querySelector<HTMLButtonElement>('[data-row]:not(:disabled)');
        if (first) { event.preventDefault(); first.click(); }
      } else if ((key === 'arrowdown' || key === 'arrowup') && !open) this.step(event, key === 'arrowdown' ? 1 : -1);
      else if ((key === 'arrowright' || key === 'arrowleft') && open) this.turn(event, key === 'arrowright' ? 1 : -1);
    });
  }
  /** Arrow keys walk the rows of the overview. */
  protected step(event: KeyboardEvent, by: number): void {
    const rows = [...this.root.querySelectorAll<HTMLElement>('[data-row]:not(:disabled)')], at = rows.indexOf(this.root.ownerDocument.activeElement as HTMLElement);
    const next = rows[at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + by))];
    if (next) { event.preventDefault(); next.focus(); }
  }
  protected jumpToReplies(): void {
    this.root.querySelector<HTMLButtonElement>('.replies [data-row]:not(:disabled)')?.focus();
  }
  private turn(event: KeyboardEvent, by: number): void {
    const next = this.leads.questions()[this.position() + by]?.question;
    if (next) { event.preventDefault(); this.leads.showDesk(next.id); }
  }
}
