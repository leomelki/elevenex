import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { EaseSwapComponent, FoldComponent, IconComponent, StatusGlyphComponent, TickerComponent, TooltipDirective } from '../../src/app/ui';
import { StageGlyphComponent } from '../../src/app/tasks/lifecycle/stage-glyph.component';
import { TaskSignalComponent } from '../../src/app/tasks/outline/task-signal.component';
import { LeadMarkComponent } from './lead-mark.component';
import type { LeadSummary, LeadTask } from './lead.models';

/**
 * The sidebar's Leads section: each lead is a group, like a task, whose rows are
 * the tasks it started. The selected lead opens onto its tasks; others stay
 * folded behind their signal. A lead's caption says what it is doing now.
 */
@Component({
  selector: 'ex-lead-outline',
  imports: [EaseSwapComponent, FoldComponent, IconComponent, StatusGlyphComponent, TickerComponent, TooltipDirective, StageGlyphComponent, TaskSignalComponent, LeadMarkComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-outline.component.html',
  styleUrl: './lead-outline.component.css',
})
export class LeadOutlineComponent {
  readonly leads = input<readonly LeadSummary[]>([]);
  readonly selectedLead = input<string | null>(null);
  readonly selectedTask = input<string | null>(null);
  readonly showProjects = input(false);
  readonly selectLead = output<string>();
  readonly selectTask = output<{ readonly leadId: string; readonly taskId: string }>();
  readonly newLead = output<HTMLElement>();

  /** Manual folds win over the default (open while selected). */
  private readonly folds = signal<ReadonlyMap<string, boolean>>(new Map());

  protected isOpen(lead: LeadSummary): boolean {
    return this.folds().get(lead.id) ?? (lead.id === this.selectedLead() || lead.tasks.some(task => task.id === this.selectedTask()));
  }

  protected toggle(lead: LeadSummary): void {
    const open = !this.isOpen(lead);
    this.folds.update(folds => new Map(folds).set(lead.id, open));
  }

  /** Tasks you took over leave the lead; they live in your Tasks now. */
  protected shown(lead: LeadSummary): readonly LeadTask[] {
    return lead.tasks.filter(task => !task.released);
  }

  protected running(lead: LeadSummary): number {
    return lead.tasks.filter(task => !task.planned && task.status === 'running').length;
  }

  protected taskMeta(task: LeadTask): string {
    if (task.planned) return 'next';
    if (task.status === 'attention') return 'you';
    if (task.askedLead) return 'lead';
    if (task.status === 'running') return task.time ?? '';
    if (task.pr) return task.pr;
    return task.time ?? '';
  }

  protected taskLabel(task: LeadTask): string {
    if (task.planned) return `${task.title}, planned`;
    if (task.status === 'attention') return `${task.title}, waiting on you`;
    if (task.askedLead) return `${task.title}, asked its lead`;
    return `${task.title}, ${task.status === 'running' ? 'running' : task.status === 'failed' ? 'failed' : 'done'}`;
  }

  protected add(event: Event): void {
    if (event.currentTarget instanceof HTMLElement) this.newLead.emit(event.currentTarget);
  }
}
