import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { TaskPeekDirective, TaskToolActionsComponent, type TaskPeekProvider, type TaskToolRequest } from '../tasks';
import { ButtonComponent, IconComponent } from '../ui';
import { joinWords } from './lead-signal';
import type { LeadEntryView } from './lead.models';

interface PlanRow {
  readonly entry: LeadEntryView;
  readonly number: number;
  /** “after 1 and 2”, by plan numbers. */
  readonly after: string;
  readonly adopted: boolean;
}

/**
 * The lead's plan, inside the reply that proposes it (§4.4). In Ask first it
 * offers Start N tasks and Change. Once started it is a record: number, title,
 * one-line brief and dependencies, with no live status (the sidebar and the
 * Tasks side view carry that). A row opens its task. Re-planning adds a new
 * card in a later reply; history is never edited.
 */
@Component({
  selector: 'ex-lead-plan',
  imports: [NgTemplateOutlet, ButtonComponent, IconComponent, TaskToolActionsComponent, TaskPeekDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-plan.component.html',
  styleUrl: './lead-plan.component.css',
})
export class LeadPlanComponent {
  readonly entries = input.required<readonly LeadEntryView[]>();
  readonly collapsible = input(false);
  protected readonly expanded = signal(false);
  /** Ask first: the plan waits for Start. */
  readonly proposed = input(false);
  /** Start is being saved. */
  readonly starting = input(false);
  readonly start = output<void>();
  readonly changeRequested = output<void>();
  readonly peek = input<TaskPeekProvider | null>(null);
  readonly toolRequested = output<TaskToolRequest>();
  readonly openTask = output<string>();

  protected readonly rows = computed<readonly PlanRow[]>(() => {
    const entries = this.entries();
    const numbers = new Map(entries.map((entry, index) => [entry.entryKey, index + 1]));
    return entries.map((entry, index) => {
      const after = (entry.after ?? []).map(key => numbers.get(key)).filter((value): value is number => value !== undefined);
      return { entry, number: index + 1, after: after.length ? `after ${joinWords(after.map(String))}` : '', adopted: entry.origin === 'adopted' };
    });
  });
  /** Entries that can start at once, and those that wait for another. */
  protected readonly now = computed(() => this.rows().filter(row => !row.after && !row.adopted).length);
  protected readonly later = computed(() => this.rows().filter(row => !!row.after).length);
  protected readonly startLabel = computed(() => `Start ${this.now()} ${this.now() === 1 ? 'task' : 'tasks'}`);

  protected rowLabel(row: PlanRow): string {
    return [`${row.number}. ${row.adopted ? 'Given by you: ' : ''}${row.entry.title}`, row.entry.brief, row.after].filter(Boolean).join(', ');
  }
}
