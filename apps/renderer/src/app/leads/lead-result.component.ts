import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import type { LeadGoal, TaskArtefactAddress } from '@elevenex/shared';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../ui';
import { ago } from './lead-view';
import { LeadStore } from './lead.store';

/** What a goal has to show: the combined work at one revision, who checked it, and what that does not say. */
@Component({
  selector: 'ex-lead-result',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-result.component.html',
  styleUrl: './lead-result.component.css',
  imports: [ButtonComponent, IconComponent, StatusGlyphComponent],
})
export class LeadResultComponent {
  readonly goal = input.required<LeadGoal>();
  readonly trial = output<TaskArtefactAddress>();
  readonly changes = output<void>();
  readonly browser = output<void>();
  protected readonly leads = inject(LeadStore);
  protected readonly passed = computed(() => this.goal().proof?.checks.filter(check => check.verdict === 'passed').length ?? 0);
  protected readonly headline = computed(() => {
    const proof = this.goal().proof, total = proof?.checks.length ?? 0;
    if (!proof) return '';
    if (proof.stale) return 'Changed since it was checked';
    return this.passed() === total ? 'Every check passed' : this.passed() + ' of ' + total + ' checks passed';
  });
  protected readonly recent = computed(() => this.goal().changes.slice(0, 4).map((text, index) => {
    const at = this.goal().dated?.[index];
    return { text, when: at ? ago(at) : '' };
  }));
  protected readonly doing = computed(() => this.leads.live().get(this.goal().session));
}
