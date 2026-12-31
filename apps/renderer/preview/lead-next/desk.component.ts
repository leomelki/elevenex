import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import type { LeadCard } from '@elevenex/shared';
import { ProjectMarkComponent } from '../../src/app/tasks';
import { ButtonComponent, FlipDirective, IconComponent, KbdComponent, SkeletonComponent, StatusGlyphComponent, TooltipDirective } from '../../src/app/ui';
import { DeskComponent } from '../../src/app/leads/desk.component';
import { LeadAnswerComponent } from '../../src/app/leads/lead-answer.component';
import { LeadQuestionComponent } from '../../src/app/leads/lead-question.component';
import { ArriveDirective } from '../../src/app/leads/lead-travel';
import { count, spelled } from '../../src/app/leads/lead-view';
import { DeskReplyComponent } from './desk-reply.component';
import { DoingLineComponent } from './doing-line.component';
import { GoalRingComponent } from './goal-ring.component';
import { PHASE_LABELS, working, type Phase } from './lead-next.models';
import { LeadViews } from './lead-next.store';
import { LiveClockComponent } from './live-clock.component';

/** What needs a decision, what is ready, what came back, and what goes on by itself. */
@Component({
  selector: 'ex-desk', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './desk.component.html',
  styleUrls: ['../../src/app/leads/lead-scroll.css', '../../src/app/leads/desk.component.css', './desk.component.css'],
  imports: [ArriveDirective, ButtonComponent, DeskReplyComponent, DoingLineComponent, FlipDirective, GoalRingComponent, IconComponent, KbdComponent, LiveClockComponent, SkeletonComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent, LeadAnswerComponent, LeadQuestionComponent],
})
export class NextDeskComponent extends DeskComponent {
  protected readonly views = inject(LeadViews);
  protected readonly phases = PHASE_LABELS;
  protected readonly busy = (phase: Phase) => working(phase);
  protected readonly ready = computed(() => this.leads.cards().filter(card => { const { phase } = this.views.of(card.task); return phase === 'ready' || phase === 'done'; }));
  protected readonly going = computed(() => this.quiet().filter(card => { const phase = this.views.of(card.task).phase; return phase !== 'ready' && phase !== 'done'; }));
  protected readonly talks = computed(() => [...this.views.unread()].reverse());
  protected readonly order = computed(() => [...this.leads.questions().map(card => card.task), '/', ...this.ready().map(card => card.task), '/', ...this.talks().map(talk => 't' + talk.id), '/', ...this.going().map(card => card.task)].join());
  protected override readonly headline = computed(() => {
    const waiting = this.leads.count(), ready = this.ready().filter(card => this.views.of(card.task).phase === 'ready').length, replies = this.talks().filter(talk => talk.state === 'answered').length;
    if (waiting) return spelled(waiting) + (waiting === 1 ? ' thing needs you' : ' things need you');
    if (ready) return spelled(ready) + (ready === 1 ? ' goal is ready' : ' goals are ready');
    return replies ? spelled(replies) + ' new ' + (replies === 1 ? 'reply' : 'replies') : 'Nothing needs you';
  });
  protected readonly atWork = computed(() => this.agents() ? count(this.agents(), 'agent') + ' at work' : '');
  protected title(goal: number): string { return this.leads.cards().find(card => card.task === goal)?.title ?? ''; }
  protected doing(card: LeadCard): string { return this.views.of(card.task).moments[0]?.text ?? ''; }
}
