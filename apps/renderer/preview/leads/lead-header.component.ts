import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { IconButtonComponent, IconComponent, TooltipDirective } from '../../src/app/ui';
import { LeadProgressComponent } from './lead-progress.component';
import { LeadMarkComponent } from './lead-mark.component';
import type { LeadSummary } from './lead.models';

/**
 * Above a lead's chat, in the task header's place and shape: its mark and goal,
 * the checkout it reads (never writes), its progress (one segment per task,
 * which also opens the Tasks side view), then ⋯ and the panel toggle. Autonomy lives in the composer, where permissions live.
 */
@Component({
  selector: 'ex-lead-header',
  imports: [IconButtonComponent, IconComponent, TooltipDirective, LeadProgressComponent, LeadMarkComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-header.component.html',
  styleUrl: './lead-header.component.css',
})
export class LeadHeaderComponent {
  readonly lead = input.required<LeadSummary>();
  readonly repo = input('web');
  readonly base = input('main');
  readonly panelOpen = input(false);
  readonly panelToggle = output<void>();
  readonly menuRequested = output<void>();
}
