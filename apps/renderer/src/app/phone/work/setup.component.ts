import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import type { WorkspaceTask, WorkspaceTaskRecovery } from '@elevenex/shared';
import { sameBackendData } from '../../backend/same-backend-data';
import { ButtonComponent, StepListComponent } from '../../ui';
import { workspaceSetupSteps, workspaceTaskSignal } from '../../workspace/workspace-task-progress';
import type { TaskWork } from './task-work';

interface Choice {
  readonly recovery?: WorkspaceTaskRecovery;
  readonly label: string;
  readonly effect: string;
}

/** Never offer a recovery the engine did not grant on this exact checkout. */
export function recoveryChoices(task: WorkspaceTask): readonly Choice[] {
  const issue = task.setupIssue;
  if (task.state !== 'failed' || issue?.closeFailed) return [];
  const options: Choice[] = [];
  if (issue?.canUseSnapshot) options.push({
    recovery: 'snapshot', label: 'Use committed revision',
    effect: 'Open a separate, detached checkout. Local and staged changes stay in the original workspace.',
  });
  if (issue?.code === 'external-checkout') options.push({
    recovery: 'use-existing', label: 'Use existing workspace',
    effect: 'Work in this checkout, including any staged and uncommitted changes. This workspace is shared.',
  });
  if (issue?.canUseSavedRef && issue.savedCommit) options.push({
    recovery: 'use-saved-ref', label: 'Use saved revision',
    effect: 'Start from the last saved base. It may be behind the remote.',
  });
  if (issue?.canExceedWorktreeLimit) options.push({
    recovery: 'exceed-worktree-limit', label: 'Create another workspace',
    effect: 'Exceed the repository’s workspace limit for this task. This uses additional disk space.',
  });
  if (issue?.workspaceRecovery === 'restore-branch') options.push({
    recovery: 'restore-branch', label: 'Restore branch', effect: 'Return the workspace to the task’s branch.',
  });
  else if (issue?.workspaceRecovery === 'new-workspace') options.push({
    recovery: 'new-workspace', label: 'Prepare separate workspace',
    effect: 'Leave local changes where they are and prepare a separate checkout.',
  });
  else if (issue?.code !== 'external-checkout') options.push({
    label: issue?.workspaceRecovery === 'prepare' ? 'Prepare workspace' : 'Retry setup',
    effect: 'Try setup again on this saved task.',
  });
  return options;
}

@Component({
  selector: 'ex-phone-setup',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, StepListComponent],
  templateUrl: './setup.component.html',
  styleUrl: './setup.component.css',
})
export class SetupComponent {
  readonly work = input.required<TaskWork>();
  readonly task = input.required<WorkspaceTask>();
  protected readonly steps = computed(() => workspaceSetupSteps(this.task()));
  protected readonly progress = computed(() => workspaceTaskSignal(this.task()));
  protected readonly choices = computed(() => recoveryChoices(this.task()));
  protected readonly selected = signal<Choice | null>(null);
  protected readonly review = computed(() => this.choices().find(option => option === this.selected()));
  private readonly checking = signal(false);
  protected readonly blocked = computed(() => this.work().disabled() || this.checking());

  protected async retry(choice: Choice): Promise<void> {
    const work = this.work(), scope = work.hub.scope(), task = this.task(), recovery = choice.recovery;
    if (!scope || this.blocked() || !this.choices().includes(choice) || recovery && this.review() !== choice) return;
    this.checking.set(true);
    try {
      // The shell can have an older task detail read in flight. Use a fresh,
      // single-row project window for consent, independent of that read.
      const current = await work.hub.api.workspaceTasks(scope, {
        projectId: task.projectId, task: task.id, limit: 1,
      });
      if (!work.here(scope, task.id) || this.task() !== task || recovery && this.review() !== choice) return;
      if (!current.ok) { work.writing().error.set(current.error.message); return; }
      const latest = current.value.items[0];
      if (!latest || latest.id !== task.id || latest.projectId !== task.projectId || latest.repoId !== task.repoId ||
          latest.state !== task.state || latest.branchName !== task.branchName || !sameBackendData(latest.setupIssue, task.setupIssue)) {
        this.selected.set(null);
        work.writing().error.set('Setup changed. Check the latest options.');
        work.retry();
        return;
      }
      const saved = recovery === 'use-saved-ref' ? task.setupIssue?.savedCommit : undefined;
      if (await work.taskChange(task, 'Preparing workspace',
        lease => work.hub.api.workspaceRetryTask(lease, task.id, recovery, saved),
        () => !recovery || this.review() === choice)) {
        this.selected.set(null);
        work.notice.set('Setup requested. No brief was sent.');
      }
    } finally { this.checking.set(false); }
  }
}
