import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output } from '@angular/core';
import type { WorkspaceSession } from '@elevenex/shared';
import { IconComponent, STATUS_LABELS, StatusGlyphComponent } from '../../ui';
import type { TaskWork } from './task-work';
import { WorkFocus } from './work-focus';

/** Roots and children arrive in separate ordered windows. Group by the
 * organizational parent, which is independent of who delegated the work. */
export function sessionRows(rows: readonly WorkspaceSession[]): readonly WorkspaceSession[] {
  const roots = new Set(rows.filter(row => !row.parentSessionId).map(row => row.id));
  const top: WorkspaceSession[] = [], nested = new Map<number, WorkspaceSession[]>();
  for (const row of rows) {
    const parent = row.parentSessionId;
    if (!parent || !roots.has(parent)) { top.push(row); continue; }
    const group = nested.get(parent) ?? [];
    group.push(row);
    nested.set(parent, group);
  }
  return top.flatMap(row => [row, ...nested.get(row.id) ?? []]);
}

@Component({
  selector: 'ex-phone-session-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, StatusGlyphComponent],
  templateUrl: './session-list.component.html',
  styleUrl: './session-list.component.css',
})
export class SessionListComponent {
  readonly work = input.required<TaskWork>();
  readonly edit = output<WorkspaceSession>();
  readonly create = output<void>();
  protected readonly labels = STATUS_LABELS;
  protected readonly folded = computed(() => this.work().draft().folded());
  protected readonly rows = computed(() => sessionRows(this.work().group()?.rows ?? []));
  protected readonly mutable = computed(() => this.work().task()?.state === 'ready' && this.work().known() && !this.work().owner());

  private readonly destroy = inject(DestroyRef);
  private readonly focus = new WorkFocus();

  protected async older(): Promise<void> {
    const work = this.work(), scope = work.hub.scope(), taskId = work.id();
    if (!scope || work.group()?.older.loading || !work.group()?.older.next) return;
    const loaded = await work.outline.loadOlder(taskId, 20);
    if (this.destroy.destroyed || !work.here(scope, taskId) || !loaded.length) return;
    const first = this.rows().find(row => loaded.includes(row.id));
    if (first) this.focus.move('session-' + first.id, 'start');
  }
}
