import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceProject, WorkspaceProjectDetail } from '@elevenex/shared';
import { sameBackendData } from '../../backend/same-backend-data';
import { ButtonComponent, FoldComponent, IconComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { PhoneWorkspace } from '../phone-workspace';
import { ProjectLookComponent } from './project-look.component';
import { RepositoryPickerComponent } from './repository-picker.component';
import { WorkFocus } from './work-focus';
import { checked } from './work-guards';
import { ProjectDraft, WorkPlaces, type ProjectFolder } from './work-places';

type Lifecycle = 'archive' | 'delete';

@Component({
  selector: 'ex-phone-project-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, ProjectLookComponent, RepositoryPickerComponent, ButtonComponent, FoldComponent, IconComponent],
  templateUrl: './project-editor.component.html',
  styleUrl: './project-editor.component.css',
})
export class ProjectEditorComponent {
  readonly projectId = input<number>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly places = inject(WorkPlaces);
  protected readonly machine = computed(() => this.hub.connection.machine()?.name ?? 'this machine');
  protected readonly draft = computed(() => {
    const id = this.projectId();
    return id ? this.places.project(id) : this.places.creating();
  });
  protected readonly data = signal<WorkspaceProjectDetail | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly notice = signal('');
  protected readonly confirm = signal<Lifecycle | null>(null);
  protected readonly typed = signal('');
  protected readonly more = signal<string | null>(null);
  protected readonly initializes = computed(() => this.draft().folders().some(item => item.initialize));
  protected readonly check = signal<{ name: string; error: string; retry?: boolean } | null>(null);
  protected readonly browse = computed(() => this.draft().browsing() || !this.projectId() && !this.draft().folders().length);
  protected readonly paths = computed(() => this.projectId() ?
    this.data()?.repositories.items.map(item => item.path) ?? [] : this.draft().folders().map(item => item.path));
  protected readonly dirty = computed(() => {
    const original = this.draft().original();
    return !!original && Object.keys(this.draft().changes(original)).length > 1;
  });
  protected readonly conflict = computed(() => {
    const original = this.draft().original(), current = this.data()?.project;
    return !!current && !!original && !sameBackendData(current, original);
  });
  protected readonly locked = computed(() => {
    const write = this.draft().writing;
    return !!write.busy() || !!write.uncertain() || this.loading() || !!this.error() || !!this.confirm();
  });
  protected readonly enabled = computed(() => {
    const name = this.draft().name().trim(), checked = this.check();
    return !!this.hub.scope() && !this.locked() && !this.look()?.pending() && !!name &&
      checked?.name === name && !checked.error && !this.conflict() &&
      (this.projectId() ? this.dirty() && !!this.data() : !!this.draft().folders().length);
  });
  private readonly look = viewChild(ProjectLookComponent);
  private readonly page = viewChild.required(PhonePageComponent);
  private readonly focus = new WorkFocus();
  private readonly destroy = inject(DestroyRef);
  private readonly route = this.hub.nav.route();
  private readonly revision = signal(0);
  private readonly nameRevision = signal(0);

  constructor() {
    this.hub.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      if ((change.projects || change.reset) && !this.draft().writing.busy()) this.retry();
    });
    effect(onCleanup => {
      const id = this.projectId(), scope = this.hub.scope(), draft = this.draft();
      this.revision();
      this.confirm.set(null);
      this.typed.set('');
      this.more.set(null);
      this.loading.set(false);
      if (!id || !scope) return;
      this.loading.set(true);
      this.error.set('');
      let active = true;
      onCleanup(() => active = false);
      void this.hub.api.workspaceProject(scope, id).then(reply => {
        if (!active || !this.here(scope) || this.projectId() !== id) return;
        this.loading.set(false);
        if (!reply.ok) { this.error.set(reply.error.message); return; }
        if (reply.value.project.id !== id) { this.error.set('This project changed.'); return; }
        if (!draft.original() || !this.dirty()) draft.setOriginal(reply.value.project);
        this.data.set(reply.value);
      });
    });
    effect(onCleanup => {
      const name = this.draft().name().trim(), scope = this.hub.scope();
      const original = this.draft().original(), provider = this.hub.store.projectNameProvider();
      this.nameRevision();
      this.check.set(null);
      if (!scope || !name || this.projectId() && !original) return;
      if (original?.name.toLowerCase() === name.toLowerCase()) {
        this.check.set({ name, error: '' });
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(async () => {
        const current = () => !controller.signal.aborted && this.here(scope) && this.draft().name().trim() === name;
        try {
          const available = await provider(name, controller.signal);
          if (current()) this.check.set({ name, error: available ? '' : 'A project already uses this name.' });
        } catch {
          if (current()) this.check.set({ name, error: 'Couldn’t check this name.', retry: true });
        }
      }, 200);
      onCleanup(() => { clearTimeout(timer); controller.abort(); });
    });
    // The automatic first-project screen stays put if a project arrives while typing.
    if (this.route.screen === 'new') this.places.adding.set(this.route);
  }

  private here(scope: string): boolean {
    return !this.destroy.destroyed && this.hub.scope() === scope && this.hub.nav.route() === this.route;
  }

  protected retry(): void { this.revision.update(value => value + 1); }
  protected checkName(): void { this.nameRevision.update(value => value + 1); }

  protected choose(folder: ProjectFolder): void {
    const draft = this.draft();
    if (this.locked() || this.paths().includes(folder.path) || !this.browse()) return;
    if (this.projectId()) {
      if (!folder.initialize) draft.folders.set([folder]);
      return;
    }
    if (draft.folders().length >= 20) return;
    if (!draft.name().trim()) draft.name.set(folder.name.slice(0, 100));
    draft.folders.update(items => [...items, folder]);
    draft.browsing.set(false);
    this.page().jumpToTop();
  }

  protected remove(folder: ProjectFolder): void {
    const draft = this.draft();
    if (this.locked()) return;
    draft.folders.update(items => items.filter(item => item.path !== folder.path));
    if (!draft.folders().length && draft.name() === folder.name) draft.name.set('');
  }

  protected review(action: Lifecycle | null): void {
    if (action) this.focus.remember();
    this.typed.set('');
    this.confirm.set(action);
    this.draft().writing.error.set('');
    this.notice.set('');
    this.page().jumpToTop();
    this.focus.move(action === 'delete' ? 'confirm-name' : action ? 'review-project' : undefined);
  }

  protected async save(): Promise<void> {
    const scope = this.hub.scope(), draft = this.draft(), project = this.data()?.project;
    if (!scope || !this.here(scope) || !this.enabled()) return;
    this.notice.set('');
    const valid = () => this.hub.scope() === scope;
    if (project && project.id === this.projectId()) {
      const patch = draft.changes(project);
      const saved = await draft.writing.run('Saving changes', () => this.hub.api.workspaceUpdateProject(scope, patch), valid,
        () => this.checkProject(scope, project, null));
      if (!saved) return;
      if (saved.project.id !== project.id) { draft.writing.uncertain.set('Saving changes'); return; }
      draft.setOriginal(saved.project);
      if (!this.here(scope)) return;
      this.data.set(saved);
      this.places.visit(saved.project);
      this.notice.set('Project saved.');
      return;
    }
    const [first, ...others] = draft.folders();
    if (this.projectId() || !first) return;
    const saved = await draft.writing.run('Creating project', () => this.hub.api.workspaceCreateProject(scope, {
      name: draft.name().trim(), appearance: draft.appearance(), path: first.path,
      additionalPaths: others.map(folder => folder.path),
      repositorySetup: draft.folders().map(({ path, initialize }) => ({ path, ...(initialize ? { initialize } : {}) })),
    }), valid);
    if (!saved) return;
    this.created(saved.project, scope);
  }

  private created(project: WorkspaceProject, scope: string): void {
    this.places.visit(project);
    if (this.places.adding() === this.route) this.places.adding.set(null);
    this.places.creating.set(new ProjectDraft());
    if (this.here(scope)) this.hub.nav.open({ screen: 'new', projectId: project.id,
      mode: this.route.screen === 'new' ? this.route.mode : undefined });
  }

  protected async link(): Promise<void> {
    const draft = this.draft(), scope = this.hub.scope(), projectId = this.projectId(), folder = draft.folders()[0];
    if (!scope || !this.here(scope) || !projectId || !folder || folder.initialize || this.locked() ||
        this.paths().includes(folder.path) || !this.browse() || this.data()?.project.id !== projectId) return;
    const saved = await draft.writing.run('Linking repository', () => this.hub.api.workspaceAddRepository(scope, {
      projectId, path: folder.path,
    }), () => this.hub.scope() === scope);
    if (!saved) return;
    if (saved.project.id !== projectId) { draft.writing.uncertain.set('Linking repository'); return; }
    draft.folders.set([]);
    draft.browsing.set(false);
    if (!this.here(scope)) return;
    this.data.set(saved);
    this.notice.set('Repository added.');
  }

  protected async finish(): Promise<void> {
    const project = this.data()?.project, scope = this.hub.scope(), action = this.confirm(), draft = this.draft();
    if (!project || !scope || !this.here(scope) || !action || this.loading() || this.conflict() ||
        this.projectId() !== project.id || action === 'delete' && this.typed() !== project.name) return;
    const done = await draft.writing.run(action === 'delete' ? 'Deleting project' : 'Archiving project',
      () => action === 'delete' ? this.hub.api.workspaceDeleteProject(scope, project.id) :
        this.hub.api.workspaceArchiveProject(scope, project.id),
      () => this.hub.scope() === scope, () => this.checkProject(scope, project, action));
    if (!done) return;
    this.removed(project, action);
    if (this.here(scope)) this.hub.nav.select('projects');
  }

  private async checkProject(scope: string, project: WorkspaceProject, action: Lifecycle | null): Promise<void> {
    const [live, team] = await Promise.all([
      this.hub.api.workspaceProject(scope, project.id),
      action ? this.hub.api.workspaceLeads(scope, undefined, undefined, { project: project.id }) : null,
    ]);
    if (!this.here(scope) || this.confirm() !== action || this.data()?.project !== project ||
        action === 'delete' && this.typed() !== project.name) throw new Error('Review the project again.');
    if (!sameBackendData(checked(live), this.data())) {
      this.retry();
      throw new Error('The project changed. Review it again.');
    }
    if (team) {
      const page = checked(team);
      if ([...page.items, ...page.pinned ?? []].some(card => card.project === project.id)) {
        throw new Error('Finish this project’s team work on Desk first.');
      }
    }
  }

  private removed(project: WorkspaceProject, action: Lifecycle): void {
    if (action === 'archive') this.places.archived.update(items =>
      [{ id: project.id, name: project.name }, ...items.filter(item => item.id !== project.id)].slice(0, 12));
    this.places.forgetProject(project.id);
  }

  /** Creation has no request ID. Never synthesize a receipt from the name alone. */
  protected async reconcile(): Promise<void> {
    const draft = this.draft(), scope = this.hub.scope(), id = this.projectId(), write = draft.writing;
    if (!scope || !this.here(scope) || this.loading() || !write.uncertain()) return;
    this.loading.set(true);
    write.error.set('');
    try {
      if (!id) {
        const name = draft.name().trim();
        const taken = await this.hub.api.workspaceProjectNameAvailability(scope, name);
        if (!this.here(scope)) return;
        if (!taken.ok) { write.error.set(taken.error.message); return; }
        if (taken.value.available) {
          this.notice.set('This name is still available. Check the folders before creating the project.');
          write.uncertain.set('');
          this.checkName();
          return;
        }
        const list = await this.hub.api.workspaceProjects(scope, { cursor: this.more() ?? undefined, limit: 50 });
        if (!this.here(scope)) return;
        if (!list.ok) { write.error.set(list.error.message); return; }
        const found = list.value.items.find(item => item.name === name);
        if (found) {
          const data = await this.hub.api.workspaceProject(scope, found.id);
          if (!this.here(scope)) return;
          if (!data.ok) { write.error.set(data.error.message); return; }
          if (data.value.project.id === found.id && data.value.project.name === name &&
              draft.folders().length === data.value.repositories.items.length &&
              draft.folders().every(folder => data.value.repositories.items.some(repo => repo.path === folder.path))) {
            this.created(data.value.project, scope);
            return;
          }
        } else if (list.value.nextCursor) {
          this.more.set(list.value.nextCursor);
          return;
        }
        this.more.set(null);
        write.error.set('That name is in use. Open Projects to check the saved repositories.');
        return;
      }
      const live = await this.hub.api.workspaceProjects(scope, { project: id, limit: 1 });
      if (!this.here(scope)) return;
      if (!live.ok) { write.error.set(live.error.message); return; }
      const original = draft.original();
      if (!live.value.items.some(item => item.id === id)) {
        if (original && write.uncertain() === 'Archiving project') this.removed(original, 'archive');
        else if (write.uncertain() === 'Deleting project') this.places.forgetProject(id);
        this.hub.nav.select('projects');
        return;
      }
      const detail = await this.hub.api.workspaceProject(scope, id);
      if (!this.here(scope)) return;
      if (!detail.ok) { write.error.set(detail.error.message); return; }
      if (detail.value.project.id !== id) { write.error.set('Review the saved project.'); return; }
      this.data.set(detail.value);
      if (Object.keys(draft.changes(detail.value.project)).length === 1) draft.setOriginal(detail.value.project);
      if (detail.value.repositories.items.some(repo => repo.path === draft.folders()[0]?.path)) {
        draft.folders.set([]);
        draft.browsing.set(false);
      }
      write.uncertain.set('');
      this.review(null);
      this.notice.set('Checked the saved project. Review it before making more changes.');
    } finally { if (this.here(scope)) this.loading.set(false); }
  }
}
