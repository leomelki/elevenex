import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal } from '@angular/core';
import { CdkMenuTrigger } from '@angular/cdk/menu';
import { AgentMarkComponent } from '../../src/app/conversation';
import { ProjectMarkComponent } from '../../src/app/tasks';
import { ButtonComponent, DropdownComponent, DropdownItemComponent, DropdownMenuComponent, EaseSwapComponent, FoldComponent, IconButtonComponent, IconComponent, KbdComponent, SegmentedComponent, StatusGlyphComponent, TooltipDirective } from '../../src/app/ui';
import { LeadAnswerComponent } from '../../src/app/leads/lead-answer.component';
import { LeadFormComponent } from '../../src/app/leads/lead-form.component';
import { LeadPlaceComponent } from '../../src/app/leads/lead-place.component';
import { LeadQuestionComponent } from '../../src/app/leads/lead-question.component';
import { ArriveDirective, TravelToDirective } from '../../src/app/leads/lead-travel';
import { GoalRingComponent } from './goal-ring.component';
import { LeadResultComponent } from './lead-result.component';
import { PHASE_LABELS, working } from './lead-next.models';
import { LeadViews, NextLeadStore } from './lead-next.store';
import { LiveClockComponent } from './live-clock.component';

const LIMITS = [{ id: '', label: 'No limit' }, ...[2, 4, 8].map(count => ({ id: String(count), label: String(count) }))];
const RUNS = [{ id: '', label: 'No limit' }, ...[10, 25, 50].map(count => ({ id: String(count), label: String(count) }))];

/**
 * The page of a goal and of its tasks. Everything it did stays: tabs, keys, the
 * brief, taking over and handing back. Progress moved out, to the side panel
 * that every other tool uses, so there is one panel and never two.
 */
@Component({
  selector: 'ex-lead-place', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-place.component.html',
  styleUrls: ['../../src/app/leads/lead-scroll.css', '../../src/app/leads/lead-place.component.css', './lead-place.component.css'],
  imports: [AgentMarkComponent, ArriveDirective, ButtonComponent, CdkMenuTrigger, DropdownComponent, DropdownItemComponent, DropdownMenuComponent, EaseSwapComponent, FoldComponent, GoalRingComponent, IconButtonComponent, IconComponent, KbdComponent, LiveClockComponent, SegmentedComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent, LeadAnswerComponent, LeadFormComponent, LeadQuestionComponent, LeadResultComponent, TravelToDirective],
})
export class NextLeadPlaceComponent extends LeadPlaceComponent {
  protected readonly next = this.leads as NextLeadStore;
  protected readonly views = inject(LeadViews);
  protected override readonly split = computed(() => false);
  protected readonly phases = PHASE_LABELS;
  protected readonly view = this.next.view;
  protected readonly busy = computed(() => working(this.view().phase));
  /** Who is at it, each kind of agent once. */
  protected readonly faces = computed(() => [...new Set([...this.leads.live().values()].filter(row => row.status === 'running' && row.harness).map(row => row.harness!))].slice(0, 3));
  protected readonly limitsOpen = linkedSignal({ source: () => this.leads.current()?.task, computation: () => false });
  protected readonly parallel = LIMITS;
  protected readonly runs = RUNS;
  protected readonly limitText = computed(() => { const { parallel, assignments } = this.view().limits ?? {}; return parallel || assignments ? 'On' : 'Off'; });
  protected limit(key: 'parallel' | 'assignments', value: string): void { this.views.patch(this.view().task, view => ({ limits: { ...view.limits, [key]: value ? +value : undefined } })); }
}
