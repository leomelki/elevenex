import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { LeadEvidence } from '@elevenex/shared';
import { IconComponent } from '../ui';

/** The evidence itself, small enough for one row: a picture, a difference or a number. */
@Component({
  selector: 'ex-proof-chip', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { '[attr.data-kind]': 'proof().kind' },
  templateUrl: './proof-chip.component.html',
  styleUrl: './proof-chip.component.css',
})
export class ProofChipComponent {
  readonly proof = input.required<LeadEvidence>();
  readonly pictures = input<readonly string[]>([]);
  protected readonly shots = computed(() => { const proof = this.proof(); return proof.kind === 'shots' ? proof : null; });
  protected readonly change = computed(() => { const proof = this.proof(); return proof.kind === 'change' ? proof : null; });
  protected readonly count = computed(() => { const proof = this.proof(); return proof.kind === 'count' ? proof : null; });
  protected share(value: number, other: number): number { return Math.abs(value) / Math.max(Math.abs(other), Math.abs(value), Number.EPSILON) * 100; }
}
