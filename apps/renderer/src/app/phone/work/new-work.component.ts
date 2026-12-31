import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import type { WorkspaceRepository } from '@elevenex/shared';
import { ButtonComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { WorkRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { WorkPlaces } from './work-places';

@Component({
  selector: 'ex-phone-new-work',
  imports: [PhonePageComponent, ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './new-work.component.html',
  styles: '.submit { padding: var(--space-2) var(--phone-gutter); text-align: center; }',
})
export class NewWorkComponent {
  readonly route = input.required<Extract<WorkRoute, {screen: 'new'}>>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly leads = this.hub.leads;
  protected readonly draft = inject(WorkPlaces).brief(this.hub.nav.key());
  protected readonly projectId = computed(() => this.draft.project() ?? this.route().projectId ?? Number(this.hub.store.projects()[0]?.id ?? 0));
  protected readonly lead = computed(() => this.draft.lead() ?? this.route().mode === 'lead');
  protected readonly brief = this.draft.text;
  protected readonly repositories = signal<readonly WorkspaceRepository[]>([]);
  protected readonly repoId = computed(() => this.draft.repo() ?? this.repositories()[0]?.id ?? 0);
  protected readonly repo = computed(() => this.repositories().find(repo => repo.id === this.repoId() && repo.projectId === this.projectId()));
  protected readonly loading = signal(false);
  protected readonly busy = computed(() => !!this.leads.phase());
  private readonly destroy = inject(DestroyRef);

  constructor() {
    effect(onCleanup => {
      const projectId = this.projectId(), scope = this.hub.scope();
      if (!projectId || !scope) return;
      this.loading.set(true);
      this.repositories.set([]);
      let current = true;
      onCleanup(() => current = false);
      void this.leads.repositories(projectId).then(repositories => {
        if (!current || this.hub.scope() !== scope) return;
        this.repositories.set(repositories);
        this.loading.set(false);
      });
    });
    this.destroy.onDestroy(() => this.leads.creating.set(false));
  }

  protected projectChanged(id: number): void {
    this.draft.project.set(id);
    this.draft.repo.set(undefined);
  }

  protected write(text: string): void {
    // Changes to the live list must not redirect an unfinished prompt.
    if (this.projectId()) this.draft.project.set(this.projectId());
    if (this.repoId()) this.draft.repo.set(this.repoId());
    this.brief.set(text);
  }

  protected async start(): Promise<void> {
    const repo = this.repo(), scope = this.hub.scope(), route = this.route();
    if (!scope || !repo || !this.brief().trim() || this.busy() || this.hub.nav.route() !== route) return;
    this.leads.creating.set(true);
    const text = this.brief();
    const started = await this.leads.start(repo.id, text.trim(), this.lead(), this.leads.limitRules().defaults);
    if (started && this.brief() === text) this.brief.set('');
    if (this.destroy.destroyed || this.hub.scope() !== scope || this.hub.nav.route() !== route) return;
    this.leads.creating.set(false);
    if (!started) return;
    const selected = this.hub.store.selected();
    if (selected && selected.scopeId === scope) this.hub.nav.thread(selected);
    else this.hub.nav.select('desk');
  }
}
