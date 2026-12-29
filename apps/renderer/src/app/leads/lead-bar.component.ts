import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { WorkerMark } from './lead-view';

/** One segment for each task, so its length says how much work there is as well as how far it got. */
@Component({
  selector: 'ex-lead-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'img', '[attr.aria-label]': 'label()', '[class.dense]': 'marks().length > 24' },
  template: `@for (mark of marks(); track $index) { <i [attr.data-mark]="mark"></i> } @empty { <i></i> }`,
  styles: `
    :host { display: flex; gap: 2px; height: var(--lead-bar-height, 6px); min-width: 0; }
    :host(.dense) { gap: 1px; }
    i { flex: 1; min-width: 1px; border-radius: 2px; background: color-mix(in oklab, var(--line-strong) 45%, transparent); transition: background-color var(--dur-slow) var(--ease-out); }
    [data-mark="done"] { background: var(--accent); }
    [data-mark="running"], [data-mark="yours"], [data-mark="returned"] { background: color-mix(in oklab, var(--accent) 42%, var(--surface)); }
    [data-mark="you"] { background: var(--attention); }
    [data-mark="failed"] { background: var(--danger); }
    @media (prefers-reduced-motion: reduce) { i { transition: none; } }
  `,
})
export class LeadBarComponent {
  readonly marks = input.required<readonly WorkerMark[]>();
  protected readonly label = computed(() => this.marks().filter(mark => mark === 'done').length + ' of ' + this.marks().length + ' finished');
}
