import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { ButtonComponent, FoldComponent, IconComponent } from '../../src/app/ui';
import { CheckMarkComponent } from './check-mark.component';
import type { Check } from './lead-next.models';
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
  readonly source = output<void>();
  protected readonly opens = computed(() => !!(this.check().proof || this.check().how) && this.check().state !== 'open');
  protected readonly note = computed(() => {
    const { state, tries } = this.check();
    return state === 'running' ? (tries ?? 1) > 1 ? 'Trying again' : 'In progress' : state === 'failed' ? 'Being fixed' : '';
  });
  protected readonly shots = computed(() => { const proof = this.check().proof; return proof?.kind === 'shots' ? proof.shots : null; });
  protected readonly change = computed(() => { const proof = this.check().proof; return proof?.kind === 'change' ? proof : null; });
  protected readonly items = computed(() => { const proof = this.check().proof; return proof?.kind === 'count' ? proof.items ?? null : null; });
}
