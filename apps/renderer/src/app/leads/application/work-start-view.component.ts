import { ChangeDetectionStrategy, Component, DestroyRef, afterNextRender, computed, inject, input, output, viewChild } from '@angular/core';
import { ComposerComponent } from '../../conversation';
import type { BranchInfo } from '../../tasks';
import { DropdownComponent, IconComponent, type DropdownOption } from '../../ui';
import { WorkStartBranchMenuComponent } from '../work-start-branch-menu.component';
import { WorkStartComponent } from '../work-start.component';
import { AUTONOMY_DETAILS, AUTONOMY_LABELS, LEAD_AUTONOMY_LEVELS, workStartLabel, type WorkMode } from '../lead.models';
import { TASK_HARNESSES, WorkStartController } from './work-start.controller';

const AUTONOMY_OPTIONS: readonly DropdownOption[] = LEAD_AUTONOMY_LEVELS.map(level => ({ id: level, label: AUTONOMY_LABELS[level], detail: AUTONOMY_DETAILS[level] }));
const HARNESS_OPTIONS: readonly DropdownOption[] = TASK_HARNESSES.map(harness => ({ id: harness.provider, label: harness.label }));

/**
 * Main-area WorkStart: one draft in the ordinary composer, a Task · Lead switch
 * and Send named for what it starts. Where the work runs is chosen from the
 * composer's own toolbar (`composerSettings`): project and repository menus,
 * the Task branch dialog and agent, or the Lead's task agent and autonomy.
 * Each control is anchored to its trigger and returns focus to it.
 */
@Component({
  selector: 'ex-work-start-view',
  imports: [WorkStartComponent, ComposerComponent, DropdownComponent, IconComponent, WorkStartBranchMenuComponent],
  templateUrl: './work-start-view.component.html',
  styleUrl: './work-start-view.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkStartViewComponent {
  readonly mode = input<WorkMode>('task');
  readonly modeChange = output<WorkMode>();
  protected readonly start = inject(WorkStartController);
  protected readonly label = computed(() => workStartLabel(this.mode()));
  protected readonly placeholder = computed(() => this.mode() === 'lead' ? 'Describe the goal. The lead plans it and starts the tasks.' : 'Describe the task');
  protected readonly autonomyOptions = AUTONOMY_OPTIONS;
  protected readonly harnessOptions = HARNESS_OPTIONS;
  protected readonly projectOptions = computed<readonly DropdownOption[]>(() => this.start.projects().map(project => ({ id: project.id, label: project.name })));
  protected readonly repositoryOptions = computed<readonly DropdownOption[]>(() => this.start.repositories().map(repo => ({ id: String(repo.id), label: repo.name })));
  /** Why Send is unavailable, so a disabled Start never goes unexplained. */
  protected readonly notice = computed(() => {
    if (!this.start.projects().length) return 'Add a project to start work.';
    if (!this.start.project()) return 'Choose a project to start work.';
    if (this.start.projectLoading()) return null;
    if (this.start.projectError()) return null;
    if (!this.start.repository()) return 'Add a repository to this project to start work.';
    if (this.mode() === 'task' && !this.start.canTaskStart()) return 'This machine can’t start tasks from here yet. Update it to start a task.';
    return null;
  });
  protected readonly startable = computed(() => !this.notice() && !this.start.projectLoading() && !this.start.projectError());
  private readonly composer = viewChild.required(ComposerComponent);

  constructor() {
    inject(DestroyRef).onDestroy(this.start.activate());
    afterNextRender({ write: () => this.composer().focusEditor() });
  }

  protected chooseProject(id: string): void { this.start.chooseProject(id); }
  protected chooseRepository(id: string): void { this.start.chooseRepository(Number(id)); }
  protected chooseHarness(provider: string): void {
    const harness = TASK_HARNESSES.find(candidate => candidate.provider === provider);
    if (harness) this.start.harness.set(harness);
  }
  protected setAutonomy(id: string): void {
    const level = LEAD_AUTONOMY_LEVELS.find(candidate => candidate === id);
    if (level) this.start.autonomy.set(level);
  }
  protected chooseExisting(branch: BranchInfo): void { this.start.chooseExisting(branch); }
  protected example(text: string): void {
    this.start.setDraft(text);
    this.composer().focusEditor();
  }
  protected submit(text: string): void {
    if (this.startable()) void this.start.start(this.mode(), text);
  }
}
