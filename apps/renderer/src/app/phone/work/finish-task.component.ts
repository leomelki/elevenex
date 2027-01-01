import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal } from '@angular/core';
import type { BackendApi, WorkspaceClosePreview, WorkspaceTask } from '@elevenex/shared';
import { sameBackendData } from '../../backend/same-backend-data';
import { ButtonComponent, IconComponent } from '../../ui';
import type { TaskWork } from './task-work';
import { checked } from './work-guards';

interface Effects extends WorkspaceClosePreview {
  readonly revision?: string;
  readonly staged?: number;
}

async function effects(api: BackendApi, scope: string, task: WorkspaceTask, active: () => boolean): Promise<Effects> {
  const preview = checked(await api.workspaceClosePreview(scope, task.id));
  if (preview.taskId !== task.id || !active()) throw new Error('Review this task again.');
  if (!preview.uncommitted || task.state !== 'ready') return preview;
  // Staging is independent of working-tree edits. The preview also gives us
  // a revision so changing a file without changing the count invalidates consent.
  const index = await api.workspaceCommitPreview(scope, {
    taskId: task.id, includeUnstaged: false, excluded: [], includedSecrets: [],
  });
  if (!index.ok || index.value.taskId !== task.id) return preview;
  return { ...preview, revision: index.value.revision, staged: index.value.selected.staged };
}

@Component({
  selector: 'ex-phone-finish-task',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './finish-task.component.html',
  styleUrl: './finish-task.component.css',
})
export class FinishTaskComponent {
  readonly task = input.required<WorkspaceTask>();
  readonly work = input.required<TaskWork>();
  readonly cancelled = output<void>();
  readonly finished = output<void>();
  protected readonly preview = signal<Effects | null>(null);
  protected readonly error = signal('');
  protected readonly checking = signal(false);
  protected readonly keep = signal(false);
  protected readonly stops = computed(() => {
    const row = this.preview();
    return !!row && !!(row.running || row.terminals || row.actions || row.apps);
  });
  protected readonly disabled = computed(() => !this.preview() || this.work().disabled() || this.checking() ||
    !!this.preview()?.uncommitted && !this.keep());
  private readonly refresh = signal(0);
  private readonly destroy = inject(DestroyRef);

  constructor() {
    effect(onCleanup => {
      const task = this.task(), work = this.work(), scope = work.hub.scope();
      this.refresh();
      this.preview.set(null);
      this.keep.set(false);
      this.error.set('');
      if (!scope || work.owner() || !work.known()) return;
      let active = true;
      onCleanup(() => active = false);
      const current = () => active && work.here(scope, task.id) && task === work.task();
      void effects(work.hub.api, scope, task, current).then(row => {
        if (current()) this.preview.set(row);
      }).catch(issue => { if (current()) this.error.set(issue.message); });
    });
  }

  protected retry(): void { this.refresh.update(value => value + 1); }

  protected async finish(): Promise<void> {
    const work = this.work(), scope = work.hub.scope(), task = this.task(), shown = this.preview();
    if (!scope || !shown || this.disabled() || !work.here(scope, task.id) || task !== work.task()) return;
    const current = () => !this.destroy.destroyed && work.here(scope, task.id) &&
      shown === this.preview() && task === work.task() && (!shown.uncommitted || this.keep());
    this.checking.set(true);
    this.error.set('');
    try {
      const latest = await effects(work.hub.api, scope, task, current);
      if (!current()) return;
      if (!sameBackendData(latest, shown)) {
        this.preview.set(latest);
        this.keep.set(false);
        this.error.set('The effects changed. Review them again before closing.');
        return;
      }
      const confirmed = await work.taskChange(task, 'Closing task', lease => work.hub.api.workspaceFinishTask(lease, {
        taskId: task.id, confirmStop: this.stops(), confirmedApps: shown.apps,
      }), current);
      if (confirmed) {
        work.notice.set('Task closed.');
        if (!this.destroy.destroyed) this.finished.emit();
      } else if (current()) this.retry();
    } catch (issue) {
      if (current()) {
        this.preview.set(null);
        this.error.set(issue instanceof Error ? issue.message : 'Couldn’t check this task.');
      }
    } finally { this.checking.set(false); }
  }
}
