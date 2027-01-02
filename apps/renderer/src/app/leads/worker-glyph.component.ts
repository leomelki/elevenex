import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { WORKER_LABELS, type WorkerMark } from './lead-view';

/**
 * Tasks are rounded squares and conversations are circles, so a task of a goal
 * never looks like the lead itself. A square whose edge runs has an agent at
 * work in it.
 */
@Component({
  selector: 'ex-worker-glyph',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[attr.data-mark]': 'mark()' },
  template: `<svg [attr.width]="size()" [attr.height]="size()" viewBox="0 0 14 14" role="img" [attr.aria-label]="label()"
    fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    @if (mark() === 'done') {
      <rect x="1" y="1" width="12" height="12" rx="3.5" fill="currentColor" stroke="none" />
      <path class="inverse" d="M4.4 7.2l1.7 1.7 3.5-3.8" />
    } @else {
      <rect x="1.75" y="1.75" width="10.5" height="10.5" rx="3"
        [attr.stroke-dasharray]="mark() === 'planned' ? '2.4 2' : null" [attr.stroke-opacity]="mark() === 'running' ? .28 : null" />
      @switch (mark()) {
        @case ('running') { <rect class="runs" x="1.75" y="1.75" width="10.5" height="10.5" rx="3" pathLength="100" stroke-width="1.8" /> }
        @case ('yours') { <circle cx="7" cy="7" r="2" fill="currentColor" stroke="none" /> }
        @case ('returned') { <rect x="4" y="7" width="6" height="3" rx="1" fill="currentColor" stroke="none" /> }
        @case ('stopped') { <rect x="4.75" y="4.75" width="4.5" height="4.5" rx="1" fill="currentColor" stroke="none" /> }
        @case ('failed') { <path d="M5.2 5.2l3.6 3.6M8.8 5.2L5.2 8.8" /> }
        @case ('waiting') { <path d="M5.75 5v4M8.25 5v4" /> }
        @case ('you') { <path d="M7 4.2v3.2M7 9.7v.05" /> }
      }
    }
  </svg>`,
  styles: `
    :host { display: inline-flex; flex: none; color: var(--ink-muted); }
    svg { display: block; overflow: visible; }
    :host([data-mark="running"]) { color: var(--running); }
    :host([data-mark="you"]) { color: var(--attention); }
    :host([data-mark="failed"]) { color: var(--danger); }
    :host([data-mark="yours"]), :host([data-mark="stopped"]) { color: var(--ink); }
    .inverse { stroke: var(--surface-raised); }
    .runs { stroke-dasharray: 28 72; animation: runs 1.5s linear infinite; animation-play-state: var(--ex-live-play-state, running); }
    @keyframes runs { to { stroke-dashoffset: -100; } }
    @media (prefers-reduced-motion: reduce) { .runs { animation: none; } }
  `,
})
export class WorkerGlyphComponent {
  readonly mark = input.required<WorkerMark>();
  readonly size = input(14);
  protected readonly label = computed(() => WORKER_LABELS[this.mark()]);
}
