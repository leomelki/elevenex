import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceSession } from '@elevenex/shared';
import type { ChatSelection } from '../../session-chat/session-chat.store';
import { IconComponent } from '../../ui';
import type { PhoneTarget } from '../host/phone-engine';
import { PhoneWorkspace } from '../phone-workspace';
import { ThreadWindow } from '../threads/thread-window';

@Component({
  selector: 'ex-phone-thread-choice',
  imports: [IconComponent],
  templateUrl: './thread-choice.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ThreadChoiceComponent {
  readonly target = input.required<PhoneTarget>();
  readonly chosen = output<ChatSelection>();
  private readonly hub = inject(PhoneWorkspace);
  protected readonly query = signal('');
  protected readonly legacy = signal(false);
  protected readonly list = new ThreadWindow(this.hub.connection.engine, () => this.legacy.set(true));
  private readonly task = computed(() => {
    const task = this.hub.task(), target = this.target();
    return this.hub.scope() === target.scopeId && task?.id === target.taskId && task.state === 'ready' && !task.archivedAt ? task : null;
  });
  // The directory spans every task. A name narrows the search but never proves membership.
  private readonly search = computed(() => {
    const task = this.task();
    return task ? [task.name.slice(0, 60), this.query()].join(' ').trim() : null;
  });
  protected readonly rows = computed(() => {
    const task = this.task();
    if (!task) return [];
    const rows = this.legacy()
      ? this.hub.store.conversations().get(task.id)?.rows.filter(row =>
        row.name.toLowerCase().includes(this.query().trim().toLowerCase())) ?? []
      : this.list.items().filter(row => row.task.id === task.id && row.task.projectId === task.projectId &&
        row.task.branchName === task.branchName).map(row => row.session);
    return rows.filter(row => row.taskId === task.id && row.status !== 'archived' && !row.archivedAt);
  });

  constructor() {
    this.hub.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => this.list.update(change));
    effect(cleanup => {
      const scope = this.target().scopeId, query = this.search();
      if (query === null || this.legacy()) return;
      this.list.select(scope, 'all', query);
      const start = () => void this.list.load(scope, query);
      this.list.loading.set(true);
      const delay = this.query() ? setTimeout(start, 180) : undefined;
      if (!delay) untracked(start);
      cleanup(() => { clearTimeout(delay); this.list.cancel(); });
    });
  }

  protected load(mode: 'more' | 'retry'): void {
    const query = this.search();
    if (query !== null) void this.list.load(this.target().scopeId, query, mode);
  }

  protected choose(row: WorkspaceSession): void {
    if (this.task()?.state === 'ready' && this.rows().includes(row)) {
      this.chosen.emit({ ...this.target(), sessionId: row.id });
    }
  }
}
