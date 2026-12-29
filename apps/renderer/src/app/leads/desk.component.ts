import { ChangeDetectionStrategy, Component, ElementRef, computed, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { LeadCard } from '@elevenex/shared';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, IconComponent, KbdComponent, SkeletonComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { LeadAnswerComponent } from './lead-answer.component';
import { LeadBarComponent } from './lead-bar.component';
import { LeadQuestionComponent } from './lead-question.component';
import { ArriveDirective } from './lead-travel';
import { LeadStore } from './lead.store';
import { ago, cardMarks, cardStatus, count, spelled, whyNow } from './lead-view';

/** The queue shows as marks up to here. The count beside it always has the total. */
const MARKS = 7;

/** What needs a person, in order; one question at full attention; or the quiet stretch until something does. */
@Component({
  selector: 'ex-desk',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './desk.component.html',
  styleUrls: ['./lead-scroll.css', './desk.component.css'],
  imports: [ArriveDirective, ButtonComponent, IconComponent, KbdComponent, SkeletonComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent, LeadAnswerComponent, LeadBarComponent, LeadQuestionComponent],
  host: { '[style.--hue]': 'hue()' },
})
export class DeskComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly deskId = this.leads.workspace.deskQuestion;
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly why = whyNow;
  protected readonly ago = ago;
  protected readonly status = (card: LeadCard) => cardStatus(card, this.leads.working(card) > 0);
  protected readonly marks = (card: LeadCard) => cardMarks(card, this.leads.working(card));
  protected readonly deferred = computed(() => this.leads.cards().filter(card => card.question?.deferred));
  protected readonly position = computed(() => this.leads.questions().findIndex(card => card.question?.id === this.deskId()));
  protected readonly queue = computed(() => {
    const all = this.leads.questions(), start = Math.max(0, Math.min(this.position() - MARKS + 2, all.length - MARKS));
    return all.slice(start, start + MARKS);
  });
  /** Goals that need nothing. Those that do are above already. */
  protected readonly quiet = computed(() => {
    const asked = new Set(this.leads.questions().map(card => card.task));
    return this.leads.cards().filter(card => !asked.has(card.task));
  });
  protected readonly agents = computed(() => this.leads.cards().reduce((sum, card) => sum + this.leads.working(card), 0));
  protected readonly headline = computed(() => {
    const waiting = this.leads.count();
    return waiting ? spelled(waiting) + (waiting === 1 ? ' thing needs you' : ' things need you') : 'Nothing needs you';
  });
  protected readonly working = computed(() => {
    const agents = this.agents(), goals = this.leads.cards().filter(card => this.leads.working(card) > 0).length;
    return agents ? count(agents, 'agent is', 'agents are') + ' working on ' + count(goals, 'goal') + '.' : 'No agents are running.';
  });
  protected readonly hue = computed(() => {
    const card = this.deskId() ? this.leads.current() : null;
    return card ? `var(--project-${this.leads.projectFor(card)?.hue ?? 'steel'})` : null;
  });

  constructor() {
    this.leads.keys.pipe(takeUntilDestroyed()).subscribe(event => {
      const key = event.key.toLowerCase(), open = this.deskId();
      if (key === 'o' && open) { event.preventDefault(); const card = this.leads.current(); if (card) void this.leads.open(card); }
      else if (key === 'enter' && !open) {
        const first = this.root.querySelector<HTMLButtonElement>('.stack button');
        if (first) { event.preventDefault(); first.click(); }
      } else if ((key === 'arrowdown' || key === 'arrowup') && !open) this.step(event, key === 'arrowdown' ? 1 : -1);
      else if ((key === 'arrowright' || key === 'arrowleft') && open) this.turn(event, key === 'arrowright' ? 1 : -1);
    });
  }
  /** Arrow keys walk the rows of the overview. */
  protected step(event: KeyboardEvent, by: number): void {
    const rows = [...this.root.querySelectorAll<HTMLElement>('[data-row]')], at = rows.indexOf(this.root.ownerDocument.activeElement as HTMLElement);
    const next = rows[at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + by))];
    if (next) { event.preventDefault(); next.focus(); }
  }
  private turn(event: KeyboardEvent, by: number): void {
    const next = this.leads.questions()[this.position() + by]?.question;
    if (next) { event.preventDefault(); this.leads.showDesk(next.id); }
  }
}
