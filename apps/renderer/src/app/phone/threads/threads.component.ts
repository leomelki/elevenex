import { ChangeDetectionStrategy, Component, computed, inject, viewChild } from '@angular/core';
import type { SessionChatDraftTarget } from '@elevenex/shared';
import { FittedHighlightDirective, IconComponent } from '../../ui';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { PhoneWorkspace } from '../phone-workspace';
import { filters, TaskSearch, ThreadDirectory, type ThreadFilter } from './thread-directory';
import { ThreadRowComponent } from './thread-row.component';

@Component({
  selector: 'ex-phone-threads',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [TaskSearch],
  imports: [PhonePageComponent, IconComponent, FittedHighlightDirective, ThreadRowComponent, PhoneMarkComponent],
  templateUrl: './threads.component.html',
  styleUrl: './threads.component.css',
})
export class ThreadsComponent {
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly store = this.hub.store;
  protected readonly nav = this.hub.nav;
  protected readonly directory = inject(ThreadDirectory);
  protected readonly search = inject(TaskSearch);
  protected readonly filters = filters;
  private readonly screen = viewChild(PhonePageComponent);
  protected readonly older = computed(() => {
    const groups = this.store.conversations(), archive = this.directory.archive();
    const query = this.directory.query().toLocaleLowerCase().trim();
    return this.store.taskRows().filter(task => {
      const group = groups.get(task.id);
      if (archive) return group?.archive.exists && [task.name, task.projectName, task.branchName].join(' ').toLocaleLowerCase().includes(query);
      return group?.older.next || group?.rows.some(row => row.childCount);
    });
  });
  protected readonly moreTasks = computed(() => {
    const present = new Set(this.directory.matches().map(row => row.task.id));
    return this.search.rows().filter(task => !present.has(task.id));
  });

  constructor() {
    this.search.state.set(this.directory.archive() ? 'finished' : 'active');
    this.search.query.set(this.directory.filter() === 'All' ? this.directory.query() : '');
  }

  protected filter(value: ThreadFilter): void {
    this.directory.filter.set(value);
    this.directory.count.set(40);
    this.search.query.set(value === 'All' ? this.directory.query() : '');
  }

  protected toggleArchive(): void {
    this.directory.archive.update(value => !value);
    this.search.state.set(this.directory.archive() ? 'finished' : 'active');
    this.filter('All');
    this.screen()?.jumpToTop();
  }

  protected find(value: string): void {
    this.directory.query.set(value);
    this.directory.count.set(40);
    this.search.query.set(this.directory.filter() === 'All' ? value : '');
  }

  protected resume(target: SessionChatDraftTarget): void {
    if (target.sessionId) this.nav.thread({ taskId: target.taskId, sessionId: target.sessionId });
  }

  protected async page(cursor?: string): Promise<void> {
    await this.store.loadTasks(cursor);
    if (this.nav.route().screen !== 'threads') return;
    this.directory.count.set(40);
    this.screen()?.jumpToTop();
  }
}
