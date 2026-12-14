import { ChangeDetectionStrategy, Component, afterRenderEffect, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { DecisionQueueComponent } from '../decisions/decision-queue.component';
import type { DecisionAnswerIntent, SourceTarget } from '../decisions/decision.models';
import { LeadsWorkspace } from './leads-workspace';

/**
 * The Needs you queue in the main area (⌘I or a Needs you row). It walks every
 * item in sidebar order; decisions are fetched with their brief, and session
 * items fall back to “Open session”, which is never a dead end.
 */
@Component({
  selector: 'ex-decision-queue-view',
  imports: [DecisionQueueComponent],
  template: `
    <ex-decision-queue [active]="active()" [items]="model.needsYou()" [currentKey]="currentKey()" [decision]="decision()" [decisionLoading]="loading()" [decisionError]="loadError()"
      [reviewAvailable]="canReview()" [reviewProgress]="progress()" [approvalNote]="approvalNote()"
      [initialDraft]="decisions.draft(decisionId())" (draftChange)="decisions.editDraft($event)"
      (approvalNoteChange)="tools.editNote($event.decision, $event.text)" (reviewRequested)="tools.reviewDecision($event)" (openEvidence)="tools.openEvidence($event)"
      [lifecycle]="lifecycle()" [runningSummary]="model.runningSummary()" [now]="model.now()"
      (currentChange)="advance($event)" (answer)="answer($event)" (openLead)="openLead($event)" (openSession)="openSession($event)"
      (retryLead)="retryLead($event)" (retryDecision)="load($event)" (addNote)="openLeadFor($event)" (changePlan)="openLeadFor($event)" />`,
  styles: `:host { display: flex; flex: 1; min-height: 0; flex-direction: column; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DecisionQueueViewComponent {
  protected readonly model = inject(LeadsWorkspace);
  protected readonly leads = this.model.leads;
  protected readonly decisions = this.model.decisions;
  private readonly workspace = inject(WorkspaceStore);
  protected readonly active = computed(() => !this.workspace.overviewOpen() && this.leads.viewing()?.kind === 'queue');
  protected readonly tools = inject(PanelToolIntents);
  protected readonly canReview = computed(() => this.workspace.taskReviewAvailable() && !this.workspace.offline());
  protected readonly approvalNote = computed(() => {
    const decision = this.decision();
    return decision ? this.tools.approvalNote(Number(decision.id), decision.version) : null;
  });
  protected readonly progress = computed(() => {
    const decision = this.decision();
    return decision ? this.tools.progressFor(Number(decision.id), decision.version) : null;
  });

  protected readonly currentKey = computed(() => { const view = this.leads.main(); return view?.kind === 'queue' ? view.key : null; });
  /** The decision shown: the selected key, or the first item when none is selected. */
  protected readonly decisionId = computed(() => {
    const key = this.currentKey() ?? this.model.needsYou()[0]?.key ?? null;
    return key?.startsWith('decision:') ? Number(key.slice('decision:'.length)) : null;
  });
  protected readonly decision = computed(() => { const id = this.decisionId(); return id === null ? null : this.decisions.view(id); });
  protected readonly lifecycle = computed(() => { const id = this.decisionId(); return id === null ? null : this.decisions.lifecycles().get(id) ?? null; });
  protected readonly loading = computed(() => this.decisionId() !== null && !this.decision() && this.loadError() === null);
  private readonly loadErrors = signal<ReadonlyMap<number, string>>(new Map());
  protected readonly loadError = computed(() => { const id = this.decisionId(); return id === null ? null : this.loadErrors().get(id) ?? null; });

  constructor() {
    // A user entering or stepping through Needs you sees the checked task beside its approval.
    // Polls and note edits leave their chosen tool alone.
    let inspectedView: object | null = null, inspectedId: string | null = null;
    effect(() => {
      const view = this.leads.viewing(), decision = this.decision();
      if (!this.active() || view?.kind !== 'queue' || !decision?.reviewTaskId || !this.canReview() || decision.state !== 'open') return;
      if (inspectedView === view && inspectedId === decision.id) return;
      inspectedView = view;
      inspectedId = decision.id;
      untracked(() => this.tools.reviewDecision(decision));
    });
    effect(() => {
      const id = this.decisionId();
      if (id !== null) untracked(() => void this.load(String(id)));
    });
    // Opening the queue (a Needs you row, ⌘I, or opening it again) moves focus to its current item (plan §4.12).
    let opened: object | null = null;
    afterRenderEffect(() => {
      const view = this.leads.viewing(), queue = this.queue();
      if (!this.active() || !queue || view?.kind !== 'queue' || view === opened) return;
      const fromAdvance = opened !== null && view.key !== null && view.key === this.advancedTo;
      opened = view;
      if (!fromAdvance) queue.focusCurrent();
    });
  }

  protected async load(decisionId: string): Promise<void> {
    const id = Number(decisionId);
    this.loadErrors.update(errors => { const next = new Map(errors); next.delete(id); return next; });
    await this.decisions.load(id);
    if (this.decisionId() === id && !this.decisions.view(id))
      this.loadErrors.update(errors => new Map([...errors].slice(-16)).set(id, 'This decision could not be loaded.'));
  }
  /** The queue moved itself (J/K or after an answer settled); it already owns focus for that. */
  private advancedTo: string | null = null;
  protected advance(key: string | null): void {
    if (!this.active()) return;
    this.advancedTo = key;
    this.leads.open('queue', { key });
  }
  private readonly queue = viewChild(DecisionQueueComponent);
  protected answer(intent: DecisionAnswerIntent): void {
    const current = this.decision();
    if (this.active() && current?.id === intent.decisionId && current.version === intent.version)
      void this.decisions.answer(Number(intent.decisionId), intent.draft, intent.version);
  }
  protected openLead(leadId: string): void {
    const decision = this.decisions.record(this.decisionId() ?? -1);
    this.leads.openLead(Number(leadId), decision?.leadId === Number(leadId) ? decision.projectId : undefined);
  }
  protected openLeadFor(decisionId: string): void { const record = this.decisions.record(Number(decisionId)); if (record) this.leads.openLead(record.leadId, record.projectId); }
  protected retryLead(leadId: string): void { void this.leads.retry(Number(leadId)); }
  protected async openSession(target: SourceTarget): Promise<void> {
    const scope = this.leads.scopeId(), view = this.leads.viewing();
    if (!scope || view?.kind !== 'queue') return;
    const source = this.decisions.record(this.decisionId() ?? -1);
    const opened = await this.workspace.openSession(scope, {
      taskId: Number(target.taskId), sessionId: Number(target.sessionId),
      projectId: source?.taskId === Number(target.taskId) ? source.projectId : undefined,
    });
    if (opened && this.workspace.selected() === opened && this.leads.viewing() === view && this.leads.scopeId() === scope)
      this.leads.closeMain();
  }
}
