import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceTask, WorkspaceTaskMatch } from '@elevenex/shared';
import { projectFace } from '../../projects';
import { StageGlyphComponent, TASK_STAGE_LABELS, type ProjectMark } from '../../tasks';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { WorkspaceOutline } from '../../workspace/workspace-outline';
import { workspaceTaskSignal } from '../../workspace/workspace-task-progress';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { WorkRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { NewWorkComponent } from './new-work.component';
import { ProjectEditorComponent } from './project-editor.component';
import { ProjectWindow } from './project-window';
import { TaskComponent } from './task.component';
import { WorkPlaces } from './work-places';

@Component({
  selector: 'ex-phone-work',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, PhoneMarkComponent, NewWorkComponent, ProjectEditorComponent, TaskComponent,
    ButtonComponent, IconComponent, StatusGlyphComponent, StageGlyphComponent],
  templateUrl: './work.component.html',
  styleUrl: './work.component.css',
})
export class WorkComponent {
  readonly route = input.required<WorkRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly nav = this.hub.nav;
  protected readonly store = this.hub.store;
  protected readonly places = inject(WorkPlaces);
  protected readonly directory = new ProjectWindow(this.places.projectsPage, () => this.route().screen === 'projects');
  protected readonly projectsShown = computed(() => {
    const filter = this.places.projectQuery().trim().toLowerCase();
    return filter ? this.directory.rows().filter(row => row.name.toLowerCase().includes(filter)) : this.directory.rows();
  });
  protected readonly recent = computed(() => this.places.recent().filter(item =>
    !this.directory.rows().some(row => +row.id === item.id)));
  protected readonly outline = new WorkspaceOutline(this.hub.api);
  protected readonly closed = computed(() => {
    const route = this.route();
    return route.screen === 'project' && this.places.closed() === route.projectId;
  });
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  private readonly detail = signal<{ id: number; scope: string; version: number; mark: ProjectMark } | null>(null);
  protected readonly project = computed(() => {
    const route = this.route(), item = this.detail();
    if (route.screen !== 'project') return null;
    return this.hub.projects().get(route.projectId) ?? (item?.id === route.projectId ? item.mark : null);
  });
  protected readonly query = computed(() => {
    const filter = this.places.filter(), route = this.route();
    return route.screen === 'project' && filter?.projectId === route.projectId ? filter.query : '';
  });
  protected readonly matches = signal<readonly WorkspaceTaskMatch[]>([]);
  protected readonly finding = signal(false);
  protected readonly searchError = signal('');
  protected readonly status = workspaceTaskSignal;
  private readonly page = viewChild(PhonePageComponent);
  private readonly refresh = signal(0);

  constructor() {
    this.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      if (this.route().screen !== 'project' || !this.hub.scope()) return;
      this.outline.apply(change);
      if (change.reset || change.projects) this.retry();
    });
    effect(onCleanup => {
      const route = this.route(), scope = this.hub.scope();
      if (!scope || route.screen !== 'project') return;
      const projectId = route.projectId;
      const version = this.refresh();
      let current = true;
      onCleanup(() => current = false);
      const here = () => current && this.hub.scope() === scope && this.nav.route() === route;
      this.error.set('');
      this.loading.set(true);
      this.outline.clear(scope);
      const stored = this.places.page();
      const cursor = stored?.projectId === projectId && stored.scopeId === scope ? stored.cursor : undefined;
      const query = { projectId, cursor, state: this.closed() ? 'finished' as const : 'active' as const };
      const previous = untracked(this.detail);
      const shown = untracked(() => this.hub.projects().get(projectId)) ??
        (previous?.id === projectId && previous.scope === scope && previous.version === version ? previous.mark : null);
      void Promise.all([
        shown ? null : this.hub.api.workspaceProject(scope, projectId),
        untracked(() => this.outline.show(query, here)),
      ]).then(([detail, tasks]) => {
        if (!here()) return;
        this.loading.set(false);
        if (detail && !detail.ok) { this.error.set(detail.error.message); return; }
        if (detail && detail.value.project.id !== projectId) { this.error.set('This project changed.'); return; }
        const project = detail?.value.project;
        const mark = shown ?? (project && projectFace({ name: project.name, ...project.appearance }));
        if (mark) {
          this.detail.set({ id: projectId, scope, version, mark });
          this.places.visit({ id: projectId, name: mark.name });
        }
        if (!tasks?.ok) this.error.set(tasks?.error.message || 'Couldn’t load the task list.');
      });
    });
    effect(onCleanup => {
      const route = this.route(), scope = this.hub.scope(), query = this.query().trim(), closed = this.closed();
      this.refresh();
      this.matches.set([]);
      this.searchError.set('');
      this.finding.set(false);
      if (!scope || route.screen !== 'project' || query.length < 2) return;
      let current = true;
      this.finding.set(true);
      const timer = setTimeout(async () => {
        const result = await this.hub.api.workspaceSearchTasks(scope, {
          projectId: route.projectId, query, state: closed ? 'finished' : 'active',
        });
        if (!current || this.hub.scope() !== scope || this.nav.route() !== route || this.query().trim() !== query) return;
        this.finding.set(false);
        if (result.ok) this.matches.set(result.value);
        else this.searchError.set(result.error.message);
      }, 180);
      onCleanup(() => { current = false; clearTimeout(timer); });
    });
  }

  protected retry(): void { this.refresh.update(n => n + 1); }

  protected showClosed(): void {
    const route = this.route();
    if (route.screen !== 'project') return;
    this.places.page.set(null);
    this.places.closed.set(this.closed() ? null : route.projectId);
    this.page()?.jumpToTop();
  }

  protected pageOfTasks(cursor?: string): void {
    const route = this.route(), scopeId = this.hub.scope();
    if (route.screen !== 'project' || !scopeId) return;
    this.places.page.set(cursor ? { scopeId, projectId: route.projectId, cursor } : null);
    this.page()?.jumpToTop();
  }

  protected projects(cursor?: string | null): void {
    this.directory.show(cursor);
    this.page()?.jumpToTop();
  }

  protected start(projectId?: number, adding = false): void {
    const visit = { screen: 'new', projectId } as const;
    this.places.adding.set(adding ? visit : null);
    this.nav.open(visit);
  }

  protected stage(task: WorkspaceTask): string {
    return this.status(task)?.label ?? TASK_STAGE_LABELS[task.state === 'finished' ? 'closed' : task.stage];
  }

  protected async restore(projectId: number): Promise<void> {
    const scope = this.hub.scope(), route = this.route(), state = this.places.restore;
    if (!scope || this.nav.route() !== route || !this.places.archived().some(item => item.id === projectId)) return;
    if (state.busy() || state.uncertain()) return;
    this.places.restoring.set(projectId);
    const result = await state.run('Restoring project', () => this.hub.api.workspaceRestoreProject(scope, projectId),
      () => this.hub.scope() === scope);
    if (!state.uncertain()) this.places.restoring.set(null);
    if (!result) return;
    this.places.archived.update(items => items.filter(item => item.id !== projectId));
    this.places.projectsPage.set(null);
    if (this.nav.route() === route) this.nav.open({ screen: 'project', projectId });
  }

  protected async checkRestored(): Promise<void> {
    const scope = this.hub.scope(), route = this.route(), state = this.places.restore, id = this.places.restoring();
    if (!scope || !id || state.busy() || !state.uncertain()) return;
    state.busy.set('Checking project');
    state.error.set('');
    try {
      const result = await this.hub.api.workspaceProjects(scope, { project: id, limit: 1 });
      if (this.hub.scope() !== scope || this.nav.route() !== route || this.places.restoring() !== id) return;
      if (!result.ok) { state.error.set(result.error.message); return; }
      if (result.value.items.some(item => item.id === id)) {
        this.places.archived.update(items => items.filter(item => item.id !== id));
        this.nav.open({ screen: 'project', projectId: id });
      } else state.error.set('This project is still archived.');
      state.uncertain.set('');
      this.places.restoring.set(null);
    } finally { state.busy.set(''); }
  }
}
