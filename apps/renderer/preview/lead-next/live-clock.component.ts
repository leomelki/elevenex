import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { clock } from './lead-next.models';
import { LiveClock } from './lead-next.store';

/** Time that moves is the plainest sign of life. Every digit has the same width, so nothing beside it shifts. */
@Component({
  selector: 'ex-live-clock', changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'timer', 'aria-live': 'off' },
  template: `{{ text() }}`,
  styles: `:host { flex: none; font-variant-numeric: tabular-nums; white-space: nowrap; }`,
})
export class LiveClockComponent {
  readonly since = input.required<number>();
  private readonly time = inject(LiveClock);
  protected readonly text = computed(() => clock(this.since(), this.time.now()));
}
