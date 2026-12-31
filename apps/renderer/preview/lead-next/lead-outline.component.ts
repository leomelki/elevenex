import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ProjectMarkComponent } from '../../src/app/tasks';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective } from '../../src/app/ui';
import { LeadOutlineComponent } from '../../src/app/leads/lead-outline.component';
import { WorkerGlyphComponent } from '../../src/app/leads/worker-glyph.component';
import { GoalRingComponent } from './goal-ring.component';
import { working, type Phase } from './lead-next.models';
import { LeadViews } from './lead-next.store';
import { LiveClockComponent } from './live-clock.component';

/** The outline as it is. The ring takes the place of the glyph and time the place of the fraction. */
@Component({
  selector: 'ex-lead-outline', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-outline.component.html',
  styleUrls: ['../../src/app/leads/lead-outline.component.css', './lead-outline.component.css'],
  imports: [ButtonComponent, FoldComponent, GoalRingComponent, IconComponent, LiveClockComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent, WorkerGlyphComponent],
})
export class NextLeadOutlineComponent extends LeadOutlineComponent {
  protected readonly views = inject(LeadViews);
  protected readonly busy = (phase: Phase) => working(phase);
  protected replied(task: number): boolean { return this.views.unread().some(talk => talk.goal === task && talk.state === 'answered'); }
}
