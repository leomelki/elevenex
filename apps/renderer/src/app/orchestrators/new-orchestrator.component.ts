import { afterNextRender, ChangeDetectionStrategy, Component, computed, DestroyRef, effect, ElementRef, inject, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { ORCHESTRATOR_PROVIDERS, type OrchestratorCreate, type WorkspaceRepository } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { ButtonComponent, DropdownComponent } from '../ui';
import { OrchestratorStore } from './orchestrator.store';
import { OrchestratorWindow } from './orchestrator-window';

@Component({
  selector: 'ex-new-orchestrator', imports: [ButtonComponent, DropdownComponent],
  templateUrl: './new-orchestrator.component.html', styleUrl: './new-orchestrator.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NewOrchestratorComponent {
  protected readonly store = inject(OrchestratorStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  protected readonly projects = computed(() => this.store.workspace.projects().map(p => ({ id: p.id, label: p.name })));
  protected readonly projectId = linkedSignal(() => this.store.workspace.selectedProject()?.id.toString() ?? this.projects()[0]?.id ?? '');
  protected readonly repositories = new OrchestratorWindow<readonly WorkspaceRepository[]>();
  protected readonly repoOptions = computed(() => this.repositories.value()?.map(r => ({ id: String(r.id), label: r.name, detail: r.path })) ?? []);
  protected readonly repoId = linkedSignal(() => this.repoOptions()[0]?.id ?? '');
  protected readonly name = signal('');
  protected readonly provider = signal<OrchestratorCreate['provider']>(undefined);
  protected readonly providers = [{ id: 'default', label: 'Configured default' }, ...ORCHESTRATOR_PROVIDERS.map(id => ({ id, label: { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', pi: 'Pi' }[id] }))];
  private request?: OrchestratorCreate;
  private readonly nameInput = viewChild.required<ElementRef<HTMLInputElement>>('nameInput');

  constructor() {
    afterNextRender(() => this.nameInput().nativeElement.focus());
    effect(() => {
      const projectId = Number(this.projectId()), scope = this.store.workspace.scopeId(), offline = this.store.workspace.offline();
      untracked(() => this.repositories.connect(scope && projectId && !offline ? scope + ':' + projectId : '',
        scope && projectId && !offline ? async () => {
          const result = await this.bridge.workspaceProject(scope, projectId);
          return result.ok ? { ok: true, value: result.value.repositories.items } : result;
        } : undefined));
    });
    inject(DestroyRef).onDestroy(() => this.repositories.connect(''));
  }

  protected selectProvider(id: string): void { this.provider.set(ORCHESTRATOR_PROVIDERS.find(provider => provider === id)); }

  protected submit(): void {
    const repoId = Number(this.repoId()), name = this.name().trim(), provider = this.provider();
    if (!name || !this.repositories.value()?.some(repo => repo.id === repoId)) return;
    if (!this.request || this.request.repoId !== repoId || this.request.name !== name || this.request.provider !== provider)
      this.request = { repoId, name, provider, requestId: crypto.randomUUID() };
    void this.store.create(this.request);
  }
}
