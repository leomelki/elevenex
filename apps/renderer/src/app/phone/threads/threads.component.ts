import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, viewChild } from '@angular/core';
import type { SessionChatDraftTarget } from '@elevenex/shared';
import { FittedHighlightDirective, IconComponent } from '../../ui';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { PhoneWorkspace } from '../phone-workspace';
import { filters, TaskSearch, ThreadDirectory, type ThreadFilter } from './thread-directory';
import { ThreadRowComponent } from './thread-row.component';
import { PinnedGroupComponent } from './pinned-group.component';

@Component({
  selector: 'ex-phone-threads',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [TaskSearch],
  imports: [PhonePageComponent, IconComponent, FittedHighlightDirective, ThreadRowComponent, PhoneMarkComponent, PinnedGroupComponent],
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
  protected readonly list = this.directory.list;
  protected readonly global = computed(() => !this.directory.limited() && this.directory.filter() !== 'Drafts');
  protected readonly recent = computed(() => {
    const matches = this.directory.matches(), pins = this.directory.pinned();
    return pins.length ? matches.filter(row => !pins.some(({ pin }) => pin.sessionId === row.session.id)) : matches;
  });
  protected readonly visible = computed(() => this.global() ? this.recent() : this.recent().slice(0, this.directory.count()));
  protected readonly firstFilter = viewChild<ElementRef<HTMLButtonElement>>('filterButton');
  protected readonly archiveLinks = computed(() => {
    const links = new Map<number, number>();
    if (this.directory.archive()) {
      for (const { task, session } of this.visible()) if (!links.has(task.id)) links.set(task.id, session.id);
    }
    return links;
  });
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
    effect(() => {
      this.search.state.set(this.directory.archive() ? 'finished' : 'active');
      this.search.query.set(this.directory.limited() && this.directory.filter() === 'All' ? this.directory.query() : '');
    });
  }

  protected filter(value: ThreadFilter): void {
    this.directory.filter.set(value);
    this.directory.count.set(40);
    this.screen()?.jumpToTop();
  }

  protected toggleArchive(): void {
    this.directory.archive.update(value => !value);
    this.filter('All');
  }

  protected find(value: string): void {
    this.directory.query.set(value);
    this.directory.count.set(40);
    this.screen()?.jumpToTop();
  }

  protected async load(mode: 'latest' | 'more' | 'retry'): Promise<void> {
    const scope = this.hub.scope(), route = this.nav.route();
    if (!scope || this.list.loading()) return;
    if (mode === 'latest' && this.directory.pinned().length) this.directory.pins.retry();
    const top = mode === 'latest' || this.list.full();
    if (await this.list.load(scope, this.directory.query().trim(), mode) && top && this.nav.route() === route) {
      this.screen()?.jumpToTop();
    }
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
