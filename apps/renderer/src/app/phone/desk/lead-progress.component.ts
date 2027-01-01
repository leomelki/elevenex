import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { isTaskArtefactId, type LeadGoal, type LeadProof } from '@elevenex/shared';
import { CheckMarkComponent } from '../../leads/check-mark.component';
import { GoalRingComponent } from '../../leads/goal-ring.component';
import { PHASE_LABELS, stagesOf, working, type CheckState } from '../../leads/goal-view';
import { ago } from '../../leads/lead-view';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import type { DeskPlan } from './desk-plan';
import type { Section } from './desk-model';
import { EvidenceImageComponent } from './evidence-image.component';
import { LeadFinishComponent } from './lead-finish.component';

@Component({
  selector: 'ex-phone-lead-progress',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [GoalRingComponent, CheckMarkComponent, FoldComponent, IconComponent, StatusGlyphComponent,
    ButtonComponent, EvidenceImageComponent, LeadFinishComponent],
  templateUrl: './lead-progress.component.html',
  styleUrls: ['./desk-fields.css', './lead-progress.component.css'],
})
export class LeadProgressComponent {
  readonly plan = input.required<DeskPlan>();
  readonly goal = input.required<LeadGoal>();
  readonly sectionRequested = output<Section>();
  protected readonly ago = ago;
  protected readonly labels = PHASE_LABELS;
  protected readonly checkLabel: Record<CheckState, string> = {
    open: 'Not checked', running: 'Checking', passed: 'Passed', failed: 'Failed', untested: 'Untested',
  };
  protected readonly view = computed(() => this.plan().view());
  protected readonly stages = computed(() => stagesOf(this.view().phase, this.view().checks));
  protected readonly active = computed(() => working(this.view().phase));
  protected readonly passed = computed(() => this.view().checks.filter(row => row.state === 'passed').length);
  protected readonly doing = computed(() => {
    const live = this.plan().live();
    return [...live.values()].find(row => row.status === 'running' && row.doing)?.doing || this.view().headline;
  });
  protected readonly trial = computed(() => {
    const proof = this.goal().proof;
    return proof && !proof.stale && proof.result && isTaskArtefactId(proof.result.id) ? proof.result : null;
  });
  protected readonly checks = computed(() => {
    const goal = this.goal(), proof = goal.proof;
    return this.view().checks.map((check, i) => ({
      ...check, id: [goal.candidate, proof?.task, proof?.checkedAt, proof?.stale, check.id].join('/'),
      observation: proof?.stale ? undefined : proof?.checks[i],
    }));
  });

  protected feedback(proof: LeadProof | null, subject: string, suggestion: string): void {
    this.plan().compose(proof && !proof.stale ? { kind: 'result', candidate: proof.candidate,
      task: proof.task, checkedAt: proof.checkedAt, subject } : null, suggestion);
    this.sectionRequested.emit('Replies');
  }
}
