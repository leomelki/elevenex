import { ChangeDetectionStrategy, Component, computed, input, signal, viewChild } from '@angular/core';
import type { WorkspaceSession, WorkspaceStage, WorkspaceTask } from '@elevenex/shared';
import { StageGlyphComponent, TASK_STAGE_LABELS } from '../../tasks';
import { ButtonComponent, IconComponent } from '../../ui';
import { workspaceTaskStage } from '../../workspace/workspace.models';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { FinishTaskComponent } from './finish-task.component';
import { SessionActionsComponent } from './session-actions.component';
import { SessionListComponent } from './session-list.component';
import { SetupComponent } from './setup.component';
import { TaskWork } from './task-work';
import { WorkFocus } from './work-focus';

type Panel = 'task' | 'session' | 'finish' | 'reopen' | 'keep' | 'manage';

@Component({
  selector: 'ex-phone-task',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, IconComponent, ButtonComponent, StageGlyphComponent,
    SessionListComponent, SessionActionsComponent, SetupComponent, FinishTaskComponent],
  templateUrl: './task.component.html',
  styleUrl: './task.component.css',
})
export class TaskComponent {
  readonly taskId = input.required<number>();
  protected readonly work = new TaskWork(this.taskId);
  protected readonly hub = this.work.hub;
  protected readonly nav = this.hub.nav;
  protected readonly stage = workspaceTaskStage;
  protected readonly labels = TASK_STAGE_LABELS;
  protected readonly session = signal<number | null>(null);
  protected readonly local = signal<Panel | null>(null);
  protected readonly panel = computed(() => {
    const task = this.work.task();
    if (!task || !this.work.known() || this.work.owner() || this.work.writing().uncertain()) return null;
    if (task.state === 'finished') return this.local() === 'reopen' ? 'reopen' : null;
    if (task.state === 'finishing') return null;
    if (this.local() === 'finish') return 'finish';
    if (task.state !== 'ready') return null;
    return this.local() ?? this.work.draft().editing();
  });
  protected readonly brief = computed(() => this.work.places.briefFor(this.taskId()));
  protected readonly changed = computed(() => {
    const before = this.work.draft().original(), task = this.work.task();
    return !!before && !!task && (task.name !== before.name || task.stage !== before.stage);
  });
  protected readonly stages: readonly WorkspaceStage[] = ['planned', 'active', 'waiting'];
  protected readonly titles: Record<Panel, string> = {
    task: 'Edit task', session: 'New session', finish: 'Close task',
    reopen: 'Reopen task', keep: 'Keep task open', manage: 'Manage session',
  };
  private readonly page = viewChild.required(PhonePageComponent);
  private readonly focus = new WorkFocus();

  protected show(panel: Panel | null, session?: WorkspaceSession): void {
    const draft = this.work.draft();
    if (this.work.disabled() && panel) return;
    if (panel) this.focus.remember();
    this.session.set(session?.id ?? null);
    draft.stage.set(null);
    const task = this.work.task();
    draft.original.set(panel === 'task' && task ? { name: task.name, stage: task.stage } : null);
    this.local.set(panel === 'task' || panel === 'session' ? null : panel);
    draft.editing.set(panel === 'task' || panel === 'session' ? panel : null);
    draft.writing.error.set('');
    if (panel) {
      this.work.notice.set('');
      this.page().jumpToTop();
    }
    this.focus.move(panel === 'task' ? 'rename-task' : panel === 'session' ? 'session-name' : panel ? 'panel-head' : undefined);
  }

  protected review(task: WorkspaceTask, keep: boolean): void {
    if (this.panel() !== 'task' || this.work.disabled() || task !== this.work.task()) return;
    const draft = this.work.draft();
    if (!keep) {
      draft.taskName.set(null);
      draft.stage.set(null);
    }
    draft.original.set({ name: task.name, stage: task.stage });
    draft.writing.error.set('');
  }

  protected async save(task: WorkspaceTask): Promise<void> {
    const draft = this.work.draft(), name = (draft.taskName() ?? task.name).trim();
    if (this.panel() !== 'task' || !name || this.work.disabled() || this.changed() || task.state !== 'ready') return;
    const stage = draft.stage();
    if (name !== task.name) {
      if (!await this.work.taskChange(task, 'Renaming task', scope =>
        this.hub.api.workspaceRenameTask(scope, { taskId: task.id, name }), () => this.panel() === 'task')) return;
      draft.original.set({ name, stage: task.stage });
      draft.taskName.set(null);
    }
    const updated = this.work.task();
    if (stage && updated && updated.stage !== stage) {
      if (updated.name !== name || updated.stage !== task.stage) {
        this.work.writing().error.set('Review the updated task before changing its stage.');
        return;
      }
      if (!await this.work.taskChange(updated, 'Updating stage', scope =>
        this.hub.api.workspaceSetStage(scope, { taskId: task.id, stage }), () => this.panel() === 'task')) return;
    }
    draft.taskName.set(null);
    this.show(null);
    this.work.notice.set('Task saved.');
  }

  protected async create(task: WorkspaceTask): Promise<void> {
    const scope = this.hub.scope(), draft = this.work.draft(), name = draft.sessionName().trim();
    if (!scope || this.panel() !== 'session' || task.state !== 'ready' || this.work.disabled()) return;
    const saved = await this.work.change(task, 'Creating session', lease =>
      this.hub.api.workspaceCreateSession(lease, { taskId: task.id, ...(name ? { name } : {}) }),
      session => { if (session.taskId === task.id) this.work.outline.putSession(session); }, () => this.panel() === 'session');
    if (!saved) return;
    if (saved.taskId !== task.id) { draft.writing.uncertain.set('Creating session'); return; }
    draft.editing.set(null);
    draft.sessionName.set('');
    draft.anchor.set(saved.id);
    if (this.work.here(scope, task.id)) this.nav.thread({ taskId: task.id, sessionId: saved.id });
  }

  protected async stateChange(task: WorkspaceTask, action: 'reopen' | 'keep'): Promise<void> {
    if (this.panel() !== action || this.work.disabled()) return;
    if (action === 'keep' && !task.temporary || action === 'reopen' && task.state !== 'finished') return;
    const done = await this.work.taskChange(task, action === 'keep' ? 'Keeping task open' : 'Reopening task',
      scope => action === 'keep' ? this.hub.api.workspaceKeepTaskOpen(scope, task.id) :
        this.hub.api.workspaceReopenTask(scope, task.id), () => this.panel() === action);
    if (!done) return;
    this.show(null);
    this.work.notice.set(action === 'keep' ? 'The task will stay open.' : 'Task reopened.');
  }

  protected check(): void {
    this.show(null);
    this.work.checkSaved();
  }
}
