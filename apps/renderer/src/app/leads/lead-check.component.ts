import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { LeadImage } from '@elevenex/shared';
import { ButtonComponent, FoldComponent, IconComponent } from '../ui';
import { CheckMarkComponent } from './check-mark.component';
import type { Check } from './goal-view';
import { ProofChipComponent } from './proof-chip.component';

/** One outcome on one line. What proves it is on the right, and opens under it. */
@Component({
  selector: 'ex-lead-check', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, CheckMarkComponent, FoldComponent, IconComponent, ProofChipComponent],
  templateUrl: './lead-check.component.html', styleUrl: './lead-check.component.css',
})
export class LeadCheckComponent {
  readonly check = input.required<Check>();
  readonly open = input(false);
  readonly toggled = output<void>();
  readonly asked = output<void>();
  readonly source = output<LeadImage>();
  readonly pictures = input<ReadonlyMap<string, string>>(new Map());
  protected readonly ratio = (value: number, other: number) => 100 * Math.abs(value) / Math.max(Math.abs(value), Math.abs(other), Number.EPSILON);
  protected readonly previews = computed(() => this.shots()?.flatMap(shot => this.picture(shot) ?? []) ?? []);
  protected picture(shot: LeadImage): string | undefined { return this.pictures().get(shot.id + '@' + shot.version); }
  protected readonly opens = computed(() => !!(this.check().proof || this.check().how || this.check().detail));
  protected readonly note = computed(() => {
    const { state, tries } = this.check();
    return state === 'running' ? tries ? 'Trying again' : 'Checking' : state === 'failed' ? 'Failed' : state === 'untested' ? 'Not tested' : this.check().stale ? 'Outdated' : '';
  });
  protected readonly shots = computed(() => { const proof = this.check().proof; return proof?.kind === 'shots' ? proof.shots : null; });
  protected readonly change = computed(() => { const proof = this.check().proof; return proof?.kind === 'change' ? proof : null; });
  protected readonly items = computed(() => { const proof = this.check().proof; return proof?.kind === 'count' ? proof.items ?? null : null; });
}
