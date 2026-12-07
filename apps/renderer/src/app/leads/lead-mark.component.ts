import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { ProjectHue } from '../tasks/task.models';
import { IconComponent } from '../ui';

/**
 * A lead's identity tile: the hub icon on its project's color, so a lead reads
 * as a lead by its shape and as Payments by its color, in All projects too.
 * While the lead itself thinks, one ring breathes around it (still with reduced
 * motion). Decorative: the owning row names the lead.
 */
@Component({
  selector: 'ex-lead-mark',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class]': 'size()', '[class.live]': 'live()', '[style.--lead-hue]': "'var(--project-' + hue() + ')'", 'aria-hidden': 'true' },
  template: `<ex-icon name="lead" [size]="iconSize()" />`,
  styles: `
    :host {
      position: relative;
      display: inline-grid;
      place-items: center;
      flex: none;
      border-radius: var(--radius-sm);
      background: var(--lead-hue, var(--project-steel));
      color: var(--on-project);
    }
    :host(.xs) { width: 14px; height: 14px; border-radius: 4px; }
    :host(.sm) { width: 20px; height: 20px; border-radius: 6px; }
    :host(.md) { width: 26px; height: 26px; }
    :host(.lg) { width: 44px; height: 44px; border-radius: var(--radius-md); }
    :host::after {
      content: '';
      position: absolute;
      inset: -3px;
      border-radius: inherit;
      box-shadow: 0 0 0 1.5px var(--running);
      opacity: 0;
      pointer-events: none;
    }
    :host(.live)::after { animation: breathe 2.4s var(--ease-in-out) infinite; }
    @keyframes breathe {
      0%, 100% { opacity: 0; transform: scale(0.92); }
      50% { opacity: 0.55; transform: scale(1); }
    }
    @media (prefers-reduced-motion: reduce) {
      :host(.live)::after { animation: none; opacity: 0.45; transform: none; }
    }
  `,
})
export class LeadMarkComponent {
  readonly size = input<'xs' | 'sm' | 'md' | 'lg'>('sm');
  readonly live = input(false);
  readonly hue = input<ProjectHue>('steel');
  protected readonly iconSize = computed(() => ({ xs: 10, sm: 13, md: 15, lg: 22 })[this.size()]);
}
