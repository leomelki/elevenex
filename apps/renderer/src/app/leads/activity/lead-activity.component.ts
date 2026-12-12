import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { FoldComponent, IconComponent, TickerComponent } from '../../ui';
import { formatAge } from '../decisions/needs-you';
import type { LeadActivityAction, LeadActivityUpdate, WakeEvent } from './activity.models';
import type { TaskPeekProvider, TaskToolRequest } from '../../tasks';
import { LeadWakeComponent } from './lead-wake.component';

const ACTION_VERBS: Readonly<Record<LeadActivityAction, string>> = {
  answered: 'Answered',
  started: 'Started',
  messaged: 'Messaged',
  stopped: 'Stopped',
  merged: 'Merged',
  wrote_brief: 'Wrote brief',
};
const ACTION_ORDER: readonly LeadActivityAction[] = ['answered', 'started', 'messaged', 'stopped', 'merged', 'wrote_brief'];

/**
 * Consecutive silent update turns, collapsed to one line in the lead's chat:
 * “4 updates · Answered 2 · Started 1 · last 3m ago”. It opens in place onto
 * each update's `LeadWake` rows and the lead's one-line answer. The count rolls
 * as updates arrive; the line itself never moves.
 */
@Component({
  selector: 'ex-lead-activity',
  imports: [FoldComponent, IconComponent, TickerComponent, LeadWakeComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-activity.component.html',
  styleUrl: './lead-activity.component.css',
  host: { '[class.is-new]': 'isNew()' },
})
export class LeadActivityComponent {
  /** Oldest first. The owner appends while silent updates keep arriving. */
  readonly updates = input.required<readonly LeadActivityUpdate[]>();
  readonly now = input<number>(Date.now());
  /** Arrived while you watch: grows in once. History never animates. */
  readonly isNew = input(false);
  /** Distinct per mounted instance. */
  readonly idPrefix = input('activity');
  readonly peek = input<TaskPeekProvider | null>(null);
  readonly toolRequested = output<TaskToolRequest>();
  readonly openSession = output<WakeEvent>();

  protected readonly expanded = signal(false);
  protected readonly count = computed(() => this.updates().length);
  protected readonly actions = computed(() => {
    const counts = new Map<LeadActivityAction, number>();
    for (const update of this.updates())
      for (const action of update.actions ?? []) counts.set(action, (counts.get(action) ?? 0) + 1);
    return ACTION_ORDER.filter(action => counts.has(action)).map(action => `${ACTION_VERBS[action]} ${counts.get(action)}`);
  });
  protected readonly last = computed(() => {
    const at = this.updates().at(-1)?.at;
    if (at === undefined) return '';
    const age = formatAge(at, this.now());
    return age === 'now' ? 'just now' : `last ${age} ago`;
  });
  protected readonly label = computed(() => {
    const count = this.count();
    return [`${count} ${count === 1 ? 'update' : 'updates'} the lead handled`, ...this.actions(), this.last()].filter(Boolean).join(', ');
  });
}
