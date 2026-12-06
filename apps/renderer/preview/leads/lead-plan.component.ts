import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../src/app/ui';
import type { LeadTask } from './lead.models';

/**
 * The lead's plan, in its reply: the tasks it will start, one line on each, and
 * what comes after. In Ask first it waits for Start. Once started it is a
 * record: a glyph says where each task is, and the Tasks side view and the
 * sidebar carry the detail, so the chat never repeats them.
 */
@Component({
  selector: 'ex-lead-plan',
  imports: [ButtonComponent, IconComponent, StatusGlyphComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-plan.component.html',
  styleUrl: './lead-plan.component.css',
})
export class LeadPlanComponent {
  readonly tasks = input.required<readonly LeadTask[]>();
  readonly proposed = input(false);
  readonly start = output<void>();
  readonly changeRequested = output<void>();
  readonly openTask = output<string>();
  protected readonly now = computed(() => this.tasks().filter(task => !task.planned).length);
  protected readonly later = computed(() => this.tasks().length - this.now());
  protected state(task: LeadTask): string {
    if (this.proposed()) return task.planned ? task.after ?? 'Later' : 'Ready';
    if (task.planned) return task.after ?? 'Up next';
    if (task.released) return 'Yours now';
    if (task.status === 'attention') return 'Needs you';
    if (task.askedLead) return 'Asked the lead';
    return task.status === 'running' ? 'Working' : task.status === 'failed' ? 'Failed' : 'Done';
  }
}
