import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { Proof } from './lead-next.models';

/** The evidence itself, small enough for one row: a picture, a difference or a number. */
@Component({
  selector: 'ex-proof-chip', changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[attr.data-kind]': 'proof().kind' },
  template: `
    @if (shots(); as proof) {
      <span class="stack">@for (shot of proof.shots.slice(0, 3); track $index) { <img [src]="shot.src" alt="" /> }</span><b>{{ proof.shots.length }}</b>
    } @else if (change(); as proof) {
      <span class="bars" aria-hidden="true"><i></i><i [style.width.%]="share(proof.before, proof.after)"></i></span>
      <s>{{ proof.before }}</s><b>{{ proof.after }} {{ proof.unit }}</b>
    } @else if (count(); as proof) { <b>{{ proof.value }}</b><span>{{ proof.unit }}</span> }`,
  styles: `
    :host { display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px; min-width: 0; color: var(--ink-muted); font-size: 12.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    b { color: var(--ink); font-weight: var(--text-ui-weight); }
    s { text-decoration-thickness: 1px; }
    .stack { display: flex; }
    img { width: 38px; height: 24px; border-radius: 4px; box-shadow: 0 0 0 1px var(--line), 0 0 0 2.5px var(--proof-ground, var(--surface)); object-fit: cover; object-position: 0 0; transition: transform var(--dur-glide) var(--ease-glide), margin var(--dur-glide) var(--ease-glide); }
    img + img { margin-left: -22px; }
    :host-context(.check:hover) img + img { margin-left: -12px; }
    :host-context(.check:hover) img:first-child { transform: rotate(-3deg); }
    :host-context(.check:hover) img:last-child { transform: rotate(3deg); }
    .bars { display: grid; gap: 3px; width: 44px; }
    .bars i { height: 4px; min-width: 3px; border-radius: 2px; background: color-mix(in oklab, var(--line-strong) 55%, transparent); }
    .bars i + i { background: var(--accent); }
  `,
})
export class ProofChipComponent {
  readonly proof = input.required<Proof>();
  protected readonly shots = computed(() => { const proof = this.proof(); return proof.kind === 'shots' ? proof : null; });
  protected readonly change = computed(() => { const proof = this.proof(); return proof.kind === 'change' ? proof : null; });
  protected readonly count = computed(() => { const proof = this.proof(); return proof.kind === 'count' ? proof : null; });
  protected share(before: number, after: number): number { return Math.min(100, after / Math.max(before, 1e-6) * 100); }
}
