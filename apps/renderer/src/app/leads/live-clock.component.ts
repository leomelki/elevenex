import { ChangeDetectionStrategy, Component, Injectable, computed, inject, input } from '@angular/core';
import { clock } from './goal-view';
import { toSignal } from '@angular/core/rxjs-interop';
import { map, shareReplay, timer } from 'rxjs';

/** One timer while any running task is visible. No ticks for an idle Desk. */
@Injectable({ providedIn: 'root' })
export class LiveClock {
  readonly ticks = timer(0, 1000).pipe(map(() => Date.now()), shareReplay({ bufferSize: 1, refCount: true }));
}

/** Time that moves is the plainest sign of life. Every digit has the same width, so nothing beside it shifts. */
@Component({
  selector: 'ex-live-clock', changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'timer', 'aria-live': 'off' },
  template: `{{ text() }}`,
  styles: `:host { flex: none; font-variant-numeric: tabular-nums; white-space: nowrap; }`,
})
export class LiveClockComponent {
  readonly since = input.required<number>();
  private readonly now = toSignal(inject(LiveClock).ticks, { initialValue: Date.now() });
  protected readonly text = computed(() => this.since() ? clock(this.since(), this.now()) : '');
}
