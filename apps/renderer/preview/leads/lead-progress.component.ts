import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { TickerComponent } from '../../src/app/ui';
import type { LeadTask } from './lead.models';

/**
 * A lead's progress in one glance: one segment per task, in plan order,
 * colored by what its agent is doing. Segments ease to their new color; the
 * count rolls. Planned tasks are dashed and come last.
 */
@Component({
  selector: 'ex-lead-progress',
  imports: [TickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <span class="segments" aria-hidden="true">
      @for (task of owned(); track task.id) {
        <span class="segment" [attr.data-status]="task.planned ? 'planned' : task.status"></span>
      }
    </span>
    @if (label()) {
      <span class="label"><ex-ticker [value]="done()" /> of {{ owned().length }} done</span>
    }
    <span class="visually-hidden">{{ summary() }}</span>
  `,
  styles: `
    :host { display: inline-flex; align-items: center; gap: var(--space-2); min-width: 0; }
    .segments { display: inline-flex; gap: 3px; }
    .segment {
      width: 14px;
      height: 6px;
      border-radius: var(--radius-full);
      background: var(--line);
      transition: background-color var(--dur-slow) var(--ease-out), box-shadow var(--dur-slow) var(--ease-out);
    }
    :host(.wide) .segment { flex: 1; width: auto; }
    :host(.wide) .segments { flex: 1; }
    .segment[data-status='running'] { background: var(--running); }
    .segment[data-status='attention'] { background: var(--attention); }
    .segment[data-status='failed'] { background: var(--danger); }
    .segment[data-status='done'], .segment[data-status='review'] { background: color-mix(in oklab, var(--ink-muted) 70%, transparent); }
    .segment[data-status='planned'] { background: transparent; box-shadow: inset 0 0 0 1px var(--line-strong); opacity: 0.55; }
    .label { color: var(--ink-muted); font-size: var(--text-caption-size); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  `,
})
export class LeadProgressComponent {
  readonly tasks = input<readonly LeadTask[]>([]);
  /** Tasks you took over are yours: they leave the lead's progress. */
  protected readonly owned = computed(() => this.tasks().filter(task => !task.released));
  readonly label = input(true);
  protected readonly done = computed(() => this.owned().filter(task => !task.planned && (task.status === 'done' || task.status === 'review')).length);
  protected readonly summary = computed(() => {
    const tasks = this.owned();
    const count = (status: string) => tasks.filter(task => !task.planned && task.status === status).length;
    return [`${this.done()} of ${tasks.length} tasks done`, count('attention') && `${count('attention')} waiting on you`,
      count('running') && `${count('running')} running`, tasks.some(task => task.planned) && `${tasks.filter(task => task.planned).length} planned`]
      .filter(Boolean).join(', ');
  });
}
