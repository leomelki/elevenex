import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, output, signal } from '@angular/core';
import { ComposerComponent, type ComposerSubmission } from '../../conversation';
import { ButtonComponent } from '../../ui';
import { BranchPickerComponent, type BranchRow } from '../../tasks';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { WorkStartComponent } from '../work-start.component';
import { workStartLabel, type LeadAutonomy, type WorkMode } from '../lead.models';
import { TASK_HARNESSES, WorkStartController } from './work-start.controller';

type WorkStartChooser = 'branch' | 'repo' | 'crew';

/**
 * Main-area WorkStart: one draft, a Task · Lead switch, and labelled Start.
 * The where-line chips are the only controls for repository, branch and task
 * harness; each opens one inline chooser below the composer, which returns
 * focus to the composer when it closes.
 */
@Component({
  selector: 'ex-work-start-view',
  imports: [WorkStartComponent, ComposerComponent, ButtonComponent, BranchPickerComponent],
  template: `
    <ex-work-start [mode]="mode()" (modeChange)="modeChange.emit($event)" [autonomy]="start.autonomy()" (autonomyChange)="setAutonomy($event)"
      [project]="start.project()" [projectPickable]="false" [repo]="start.repository()?.name ?? null" [repoPickable]="workspace.repositories().length > 1"
      [branch]="start.branch()" [base]="start.base()" [existingBranch]="!!start.existing()" [crew]="start.harness()" [suggestLead]="mode() === 'task' && start.suggestLead()"
      [busy]="start.busy()" [error]="start.error()" (retry)="submit({ text: start.draft(), intent: 'send', context: [] })"
      (repoRequested)="open('repo')" (branchRequested)="open('branch')" (crewRequested)="open('crew')" (example)="start.setDraft($event)">
      <ex-composer [draft]="start.draft()" (draftChange)="start.setDraft($event)" [submitLabel]="label()" [placeholder]="placeholder()"
        [hideAgent]="true" [showSettings]="false" [showTools]="false" [showFork]="false" [showSavePreset]="false" [mentionsEnabled]="false"
        [showDictation]="false" [stoppable]="false" [modeAvailable]="false" [clearOnSubmit]="false" [submissionDisabled]="start.busy() || !start.draft().trim()"
        (submitted)="submit($event)" />
    </ex-work-start>
    @switch (chooser()) {
      @case ('branch') {
        @if (mode() === 'task') {
          <section class="chooser" aria-label="Branch for the new task">
            <div class="head">
              <label for="work-start-branch">Start from</label>
              <input id="work-start-branch" data-chooser-focus type="search" autocomplete="off" placeholder="Search existing branches" [value]="start.branchQuery()" (input)="start.searchBranches(branchSearch.value)" (keydown.escape)="close()" #branchSearch />
              <button exButton size="sm" variant="ghost" type="button" (click)="useNewBranch()">New branch from {{ start.base() }}</button>
            </div>
            @if (start.branchError(); as error) { <p role="alert">{{ error }}</p> }
            @else if (start.branchLoading() && !start.branchResults().length) { <p role="status">Searching branches…</p> }
            <ex-branch-picker label="Existing branches" [query]="start.branchQuery()" [branches]="start.branchResults()" [base]="start.base()" [disabled]="start.busy()" (pick)="pickBranch($event)" />
          </section>
        }
      }
      @case ('repo') {
        <fieldset class="chooser">
          <legend>Repository</legend>
          @for (repo of workspace.repositories(); track repo.id) {
            <label><input type="radio" name="work-start-repo" [attr.data-chooser-focus]="repo.id === start.repository()?.id ? '' : null" [checked]="repo.id === start.repository()?.id" (change)="chooseRepo(repo.id)" (keydown.escape)="close()" />{{ repo.name }}</label>
          }
          <button exButton size="sm" variant="ghost" type="button" (click)="close()">Done</button>
        </fieldset>
      }
      @case ('crew') {
        <fieldset class="chooser">
          <legend>Tasks run on</legend>
          @for (harness of harnesses; track harness.provider) {
            <label><input type="radio" name="work-start-crew" [attr.data-chooser-focus]="harness.provider === start.harness().provider ? '' : null" [checked]="harness.provider === start.harness().provider" (change)="start.harness.set(harness)" (keydown.escape)="close()" />{{ harness.label }}</label>
          }
          <button exButton size="sm" variant="ghost" type="button" (click)="close()">Done</button>
        </fieldset>
      }
    }`,
  styles: `
    :host { display: flex; flex: 1; min-height: 0; flex-direction: column; overflow: auto; }
    .chooser { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); margin: 0 var(--space-6) var(--space-3); padding: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius-md); background: var(--surface-raised); font-size: var(--text-caption-size); }
    section.chooser { flex-direction: column; align-items: stretch; }
    .head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
    .head label, legend { color: var(--ink-muted); }
    legend { float: left; margin-right: var(--space-2); padding: 0; }
    fieldset label { display: inline-flex; align-items: center; gap: var(--space-1); }
    .head input { flex: 1 1 20ch; min-width: 0; padding: var(--space-1) var(--space-2); border: 1px solid var(--line-strong); border-radius: var(--radius-sm); background: var(--surface); color: var(--ink); font: inherit; }
    .chooser p { margin: 0; color: var(--ink-muted); }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkStartViewComponent {
  readonly mode = input<WorkMode>('task');
  readonly modeChange = output<WorkMode>();
  protected readonly start = inject(WorkStartController);
  protected readonly workspace = inject(WorkspaceStore);
  protected readonly label = computed(() => workStartLabel(this.mode()));
  protected readonly placeholder = computed(() => this.mode() === 'lead' ? 'Describe the goal. The lead plans it and starts the tasks.' : 'Describe the task');
  protected readonly harnesses = TASK_HARNESSES;
  protected readonly chooser = signal<WorkStartChooser | null>(null);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected open(chooser: WorkStartChooser): void {
    this.chooser.set(chooser);
    if (chooser === 'branch' && !this.start.branchResults().length) this.start.searchBranches(this.start.branchQuery());
    requestAnimationFrame(() => this.root.querySelector<HTMLElement>('[data-chooser-focus]')?.focus());
  }
  protected close(): void {
    if (this.chooser() === 'branch') this.start.cancelBranchSearch();
    this.chooser.set(null);
    requestAnimationFrame(() => this.root.querySelector<HTMLTextAreaElement>('ex-composer textarea')?.focus());
  }
  protected chooseRepo(repoId: number): void { this.workspace.draftTaskRepository.set(String(repoId)); }
  protected pickBranch(row: BranchRow): void { if (row.kind === 'branch' && !row.task) { this.start.chooseExisting(row); this.close(); } }
  protected useNewBranch(): void { this.start.chooseNewBranch(); this.close(); }
  protected setAutonomy(autonomy: LeadAutonomy): void { this.start.autonomy.set(autonomy); }
  protected submit(submission: Pick<ComposerSubmission, 'text' | 'intent' | 'context'>): void { void this.start.start(this.mode(), submission.text); }
}
