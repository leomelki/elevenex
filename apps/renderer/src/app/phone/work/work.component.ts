import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceProjectDetail } from '@elevenex/shared';
import { IconComponent, STATUS_LABELS, StatusGlyphComponent } from '../../ui';
import { WorkspaceOutline } from '../../workspace/workspace-outline';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { WorkRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { NewWorkComponent } from './new-work.component';
import { WorkPlaces } from './work-places';

@Component({
  selector: 'ex-phone-work',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, PhoneMarkComponent, NewWorkComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './work.component.html',
})
export class WorkComponent {
  readonly route = input.required<WorkRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly nav = this.hub.nav;
  protected readonly store = this.hub.store;
  protected readonly labels = STATUS_LABELS;
  // Project pages need their own window so visiting one never replaces the global Threads page.
  protected readonly outline = new WorkspaceOutline(this.hub.api);
  private readonly places = inject(WorkPlaces);
  protected readonly closed = computed(() => {
    const route = this.route();
    return route.screen === 'project' && this.places.closed() === route.projectId;
  });
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly detail = signal<WorkspaceProjectDetail | null>(null);
  protected readonly page = computed(() => {
    const route = this.route();
    return route.screen === 'task' ? this.outline.conversations().get(route.taskId) : undefined;
  });
  protected readonly project = computed(() => {
    const route = this.route();
    return 'projectId' in route && route.projectId ? this.hub.projects().get(route.projectId) : undefined;
  });
  private readonly refresh = signal(0);

  constructor() {
    this.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      this.outline.apply(change);
      if (change.reset || change.projects) this.retry();
    });
    effect(onCleanup => {
      const route = this.route(), scope = this.hub.scope(), closed = this.closed();
      this.refresh();
      if (!scope || route.screen === 'projects' || route.screen === 'new') return;
      let current = true;
      onCleanup(() => current = false);
      this.error.set('');
      this.loading.set(true);
      this.outline.rebind(scope);
      if (route.screen === 'settings' || route.screen === 'project' && !this.project()) {
        void this.hub.api.workspaceProject(scope, route.projectId).then(reply => {
          if (!current) return;
          if (reply.ok) this.detail.set(reply.value);
          else this.error.set(reply.error.message);
          if (route.screen === 'settings') this.loading.set(false);
        });
      }
      if (route.screen === 'settings') return;
      const stored = this.places.page();
      const cursor = route.screen === 'project' && stored?.projectId === route.projectId && stored.scopeId === scope ? stored.cursor : undefined;
      const query = route.screen === 'project'
        ? { projectId: route.projectId, cursor, state: closed ? 'finished' as const : 'active' as const }
        : { projectId: null, task: route.taskId };
      void untracked(() => this.outline.show(query, () => current)).then(reply => {
        if (!current) return;
        this.loading.set(false);
        if (!reply?.ok) this.error.set(reply?.error.message || 'Couldn’t load the task list.');
        else if (route.screen === 'task' && !this.outline.task(route.taskId)) this.error.set('This task is no longer available.');
        else if (route.screen === 'task' && this.places.archive() === route.taskId && this.page()?.archive.exists) {
          void this.outline.loadArchive(route.taskId);
        }
      });
    });
  }

  protected retry(): void { this.refresh.update(n => n + 1); }

  protected showClosed(): void {
    const route = this.route();
    if (route.screen !== 'project') return;
    this.places.page.set(null);
    this.places.closed.set(this.closed() ? null : route.projectId);
  }

  protected pageOfTasks(cursor?: string): void {
    const route = this.route(), scopeId = this.hub.scope();
    if (route.screen !== 'project' || !scopeId) return;
    this.places.page.set(cursor ? { scopeId, projectId: route.projectId, cursor } : null);
  }

  protected archive(taskId: number): void {
    this.places.archive.set(taskId);
    void this.outline.loadArchive(taskId);
  }
}
