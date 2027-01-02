import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, output, viewChild } from '@angular/core';
import { ButtonComponent, EaseSwapComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { GoalRingComponent } from './goal-ring.component';
import { PHASE_LABELS, STEP_LABELS, stepOf, type Step } from './goal-view';
import { LeadAnswerComponent } from './lead-answer.component';
import { LeadQuestionComponent } from './lead-question.component';
import { LeadStore } from './lead.store';

/** What a goal waits for from the person, right where they write: an open question, a result, a way to go on. */
@Component({
  selector: 'ex-lead-dock', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, EaseSwapComponent, FoldComponent, GoalRingComponent, IconComponent, LeadAnswerComponent, LeadQuestionComponent, StatusGlyphComponent, TooltipDirective],
  templateUrl: './lead-dock.component.html', styleUrls: ['./lead-scroll.css', './lead-dock.component.css'],
})
export class LeadDockComponent {
  /** The full result is open and says the rest itself. */
  readonly resultOpen = input(false);
  readonly stepped = output<Step>();
  readonly reviewed = output<void>();
  protected readonly leads = inject(LeadStore);
  protected readonly view = this.leads.view;
  protected readonly labels = PHASE_LABELS;
  protected readonly steps = STEP_LABELS;
  protected readonly unfolded = computed(() => this.leads.tab() === 'Question');
  /** A result cannot be accepted while its goal still has a question. */
  protected readonly blocked = computed(() => this.view().phase === 'ready' && !!this.leads.goal()?.question);
  protected readonly step = computed(() => this.blocked() ? null : stepOf(this.view().phase, this.leads.canPush()));
  protected readonly asksInside = computed(() => this.resultOpen() && this.leads.live().get(this.leads.goal()?.session ?? 0)?.status === 'waiting');
  private readonly title = viewChild<ElementRef<HTMLButtonElement>>('title');
  private readonly main = viewChild<unknown, ElementRef<HTMLButtonElement>>('main', { read: ElementRef });
  private readonly asked = viewChild(LeadQuestionComponent);

  protected turn(): void { this.leads.showTab(this.unfolded() ? 'Conversation' : 'Question'); }
  focusQuestion(): void { this.title()?.nativeElement.focus({ preventScroll: true }); }
  /** For whoever had the focus on something here that is done now. */
  focus(): boolean {
    if (!this.main() && this.unfolded() && this.asked()?.focus()) return true;
    const target = this.main() ?? this.title();
    target?.nativeElement.focus({ preventScroll: true });
    return !!target;
  }
}
