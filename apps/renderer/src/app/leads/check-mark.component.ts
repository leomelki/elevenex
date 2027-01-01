import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import type { CheckState } from './goal-view';

/** Open, being looked at, proven or broken. A proof draws itself once, when it arrives. */
@Component({
  selector: 'ex-check-mark', changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'img', '[attr.aria-label]': 'labels[state()]', '[attr.data-state]': 'state()' },
  templateUrl: './check-mark.component.html',
  styleUrl: './check-mark.component.css',
})
export class CheckMarkComponent {
  readonly state = input.required<CheckState>();
  protected readonly labels: Readonly<Record<CheckState, string>> = { open: 'Not checked yet', running: 'Being checked', passed: 'Works', failed: 'Failed', untested: 'Not tested' };
}
