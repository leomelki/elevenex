import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import type { CheckState } from './lead-next.models';

/** Open, being looked at, proven or broken. A proof draws itself once, when it arrives. */
@Component({
  selector: 'ex-check-mark', changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'img', '[attr.aria-label]': 'labels[state()]', '[attr.data-state]': 'state()' },
  template: `<svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
    @switch (state()) {
      @case ('passed') { <circle cx="9" cy="9" r="8" class="ground" stroke="none" /><path class="draw" pathLength="1" stroke-width="1.9" d="M5.6 9.3l2.3 2.3 4.5-5" /> }
      @case ('failed') { <circle cx="9" cy="9" r="8" class="ground" stroke="none" /><path class="draw" pathLength="1" stroke-width="1.9" d="M6.4 6.4l5.2 5.2M11.6 6.4l-5.2 5.2" /> }
      @case ('running') { <circle cx="9" cy="9" r="6.6" stroke-width="1.6" opacity=".25" /><circle cx="9" cy="9" r="6.6" stroke-width="1.8" class="runs" pathLength="100" /> }
      @default { <circle cx="9" cy="9" r="6.6" stroke-width="1.4" /> }
    }
  </svg>`,
  styles: `
    :host { display: inline-flex; flex: none; color: var(--line-strong); }
    svg { display: block; }
    :host([data-state="passed"]) { color: var(--accent); }
    :host([data-state="failed"]) { color: var(--danger); }
    :host([data-state="running"]) { color: var(--running); }
    .ground { fill: color-mix(in oklab, currentColor 17%, transparent); }
    .runs { stroke-dasharray: 26 74; transform-origin: 9px 9px; }
    .draw { stroke-dasharray: 1; }
    @media (prefers-reduced-motion: no-preference) {
      .runs { animation: turn 1s linear infinite; animation-play-state: var(--ex-live-play-state, running); }
      .draw { animation: draw 320ms var(--ease-out) backwards; }
      .ground { transform-origin: 9px 9px; animation: pop var(--dur-deliberate) var(--ease-spring); }
    }
    @keyframes turn { to { transform: rotate(360deg); } }
    @keyframes draw { from { stroke-dashoffset: 1; opacity: 0; } 15% { opacity: 1; } }
    @keyframes pop { from { transform: scale(.4); opacity: 0; } }
  `,
})
export class CheckMarkComponent {
  readonly state = input.required<CheckState>();
  protected readonly labels: Readonly<Record<CheckState, string>> = { open: 'Not checked yet', running: 'Being checked', passed: 'Works', failed: 'Broken' };
}
