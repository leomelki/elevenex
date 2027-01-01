import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import type { WorkspaceSession } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../../ui';
import { PhoneDevice } from '../host/phone-device';
import type { TaskWork } from './task-work';
import { WorkFocus } from './work-focus';

type Operation = 'move' | 'archive' | 'delete' | 'restore';

@Component({
  selector: 'ex-phone-session-actions',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './session-actions.component.html',
  styleUrl: './session-actions.component.css',
})
export class SessionActionsComponent {
  readonly work = input.required<TaskWork>();
  readonly sessionId = input.required<number>();
  readonly dismissed = output<void>();
  protected readonly row = computed(() => this.work().outline.session(this.work().id(), this.sessionId()));
  protected readonly roots = computed(() => this.work().group()?.rows.filter(item =>
    item.id !== this.sessionId() && !item.parentSessionId) ?? []);
  protected readonly parent = signal<number | null>(null);
  protected readonly intent = signal<{ row: WorkspaceSession; operation: Operation } | null>(null);
  protected readonly selected = computed(() => this.row() === this.intent()?.row ? this.intent()?.operation : undefined);
  protected readonly stops = computed(() => {
    const row = this.row();
    return row?.status === 'running' || row?.status === 'attention' || !!row?.commandCount || !!row?.activeChildAgents?.length;
  });
  private readonly device = inject(PhoneDevice);
  private readonly destroy = inject(DestroyRef);
  private readonly focus = new WorkFocus();
  protected readonly canDelete = computed(() => {
    const row = this.row();
    return !!row?.canDelete && !row.childCount && !this.stops() && !this.device.drafts().some(entry =>
      entry.target.taskId === row.taskId && entry.target.sessionId === row.id) && !this.work().places.briefFor(row.taskId);
  });
  protected readonly canMove = computed(() => {
    const row = this.row(), parent = this.parent();
    return !!row && !row.childCount && (row.parentSessionId ?? null) !== parent &&
      (parent === null || this.roots().some(item => item.id === parent));
  });

  protected review(operation: Operation): void {
    const row = this.row();
    if (!row || this.work().disabled()) return;
    this.parent.set(row.parentSessionId ?? null);
    this.intent.set({ row, operation });
    this.focus.move(operation === 'move' ? 'destination' : 'panel-head');
  }

  protected async confirm(): Promise<void> {
    const work = this.work(), task = work.task(), row = this.row(), operation = this.selected();
    const scope = work.hub.scope();
    if (!scope || !row || !task || row.taskId !== task.id || task.state !== 'ready' || !operation || work.disabled()) return;
    const target = { taskId: task.id, sessionId: row.id }, api = work.hub.api;
    const parentSessionId = this.parent();
    const here = () => !this.destroy.destroyed && work.here(scope, task.id);
    const current = () => here() && this.row() === row && this.selected() === operation &&
      (operation !== 'delete' || this.canDelete()) && (operation !== 'move' || this.canMove() && this.parent() === parentSessionId);
    if (operation === 'move' || operation === 'restore') {
      const restore = operation === 'restore';
      if (restore !== (row.status === 'archived')) return;
      const result = await work.change(task, restore ? 'Restoring session' : 'Moving session',
        scope => restore ? api.workspaceRestoreSession(scope, target) : api.workspaceMoveSession(scope, { ...target, parentSessionId }),
        session => { if (session.taskId === task.id && session.id === row.id) work.outline.putSession(session); }, current);
      if (!result || !here()) return;
      if (result.taskId !== task.id || result.id !== row.id) {
        work.writing().uncertain.set(restore ? 'Restoring session' : 'Moving session');
        return;
      }
      work.draft().anchor.set(row.id);
      if (result.parentSessionId) work.expand(result.parentSessionId);
      work.notice.set(restore ? 'Session restored. Queued messages stay paused.' : 'Session moved.');
    } else {
      if (row.status === 'archived') return;
      const deleting = operation === 'delete', children = row.activeChildAgents;
      const result = await work.change(task, deleting ? 'Deleting session' : 'Archiving session',
        scope => deleting ? api.workspaceDeleteSession(scope, target) : api.workspaceArchiveSession(scope, {
          ...target, confirmStop: this.stops(), includeChildren: !!row.childCount,
          ...(children?.length ? { stopAgents: children } : {}),
        }), () => {
          const gone = work.group()?.rows.filter(item => item.id === row.id || item.parentSessionId === row.id);
          work.outline.removeSessions(new Set(gone?.map(item => item.id)));
        }, current);
      if (!result || !here()) return;
      work.draft().anchor.set(undefined);
      if (!deleting) work.draft().archive.set(true);
      work.notice.set(deleting ? 'Empty session deleted.' : 'Archived. You can restore it from Archive.');
    }
    work.retry();
    this.dismissed.emit();
  }
}
