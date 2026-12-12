import { ChangeDetectionStrategy, Component, computed, effect, inject, input, untracked } from '@angular/core';
import { ButtonComponent, IconComponent } from '../../ui';
import { ApprovalActionComponent } from '../decisions/approval-action.component';
import { DecisionsStore } from './decisions.store';
import { LeadsStore } from './leads.store';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';

/** The action at the foot of a branch review answers exactly the decision that opened it. */
@Component({
  selector: 'ex-review-approval',
  imports: [ApprovalActionComponent, ButtonComponent, IconComponent],
  templateUrl: './review-approval.component.html',
  styleUrl: './review-approval.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReviewApprovalComponent {
  readonly scopeId = input.required<string>();
  readonly taskId = input.required<number>();
  readonly decisionId = input.required<number>();
  readonly version = input.required<number>();
  readonly progress = input<{ viewed: number; total: number; head?: string | null } | null>(null);
  private readonly decisions = inject(DecisionsStore);
  private readonly leads = inject(LeadsStore);
  private readonly intents = inject(PanelToolIntents);
  protected readonly record = computed(() => {
    const record = this.decisions.record(this.decisionId());
    if (!record || record.kind !== 'approval' || this.leads.scopeId() !== this.scopeId()) return null;
    const task = record.taskId ?? this.leads.details().get(record.leadId)?.entries.find(entry => entry.id === record.entryId)?.taskId;
    return task === this.taskId() ? record : null;
  });
  protected readonly decision = computed(() => this.record() && this.decisions.view(this.decisionId()));
  protected readonly approval = computed(() => this.decision()?.approval);
  protected readonly note = computed(() => this.intents.approvalNote(this.decisionId(), this.version()));
  protected readonly evidencePending = computed(() => this.record()?.briefId != null && !this.decision()?.brief);
  protected readonly commit = computed(() => this.approval()?.commit);
  protected readonly differentCommit = computed(() => !!this.commit() && !!this.progress() && this.commit() !== this.progress()?.head);
  private readonly lifecycle = computed(() => this.decisions.lifecycles().get(this.decisionId()));
  protected readonly saving = computed(() => this.lifecycle()?.phase === 'saving');
  protected readonly current = computed(() => this.record()?.state === 'open' && this.record()?.version === this.version());
  protected readonly status = computed(() => {
    const record = this.record(), lifecycle = this.lifecycle();
    if (record?.state === 'withdrawn') return 'Decision withdrawn';
    if (record?.state === 'answered') return 'Answer recorded';
    if (record?.version !== this.version()) return 'The decision changed. Reopen it to review the latest request.';
    if (this.evidencePending()) return 'Open the decision to check the requested revision.';
    if (this.differentCommit()) return 'The checkout is at a different commit. Review the requested revision in the decision.';
    return lifecycle?.error ?? '';
  });
  constructor() {
    effect(() => {
      const id = this.record()?.briefId;
      if (id != null) untracked(() => void this.decisions.loadBrief(id));
    });
    effect(() => {
      const progress = this.progress();
      if (!this.current() || !progress) return;
      const value = { decisionId: this.decisionId(), version: this.version(), ...progress };
      this.intents.saveReview(value);
    });
  }
  protected approve(): void {
    if (!this.current() || !this.progress() || this.saving() || this.evidencePending() || this.differentCommit()) return;
    void this.decisions.answer(this.decisionId(), { choice: { kind: 'approve' }, note: this.note(), delegated: false, remember: false }, this.version());
  }
  protected openDecision(): void {
    if (this.record()?.state === 'open') this.leads.open('queue', { key: 'decision:' + this.decisionId() });
  }
}
