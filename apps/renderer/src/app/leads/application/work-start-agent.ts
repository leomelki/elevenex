import { Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { LEAD_WORKER_PROVIDERS, type LeadAgentPreset, type LeadResult } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import type { AgentConfig, AgentHarness } from '../../conversation';
import { callLead } from './leads-client';
import { LeadsStore } from './leads.store';

type Provider = LeadAgentPreset['provider'];
type Catalog = LeadResult<'workStartAgentCatalog'>;

const harnesses: Readonly<Record<Provider, Omit<AgentHarness, 'models'>>> = {
  claude: { id: 'claude', label: 'Claude Code', mark: 'claude' },
  codex: { id: 'codex', label: 'Codex', mark: 'codex' },
  opencode: { id: 'opencode', label: 'OpenCode', mark: 'opencode' },
  pi: { id: 'pi', label: 'Pi', mark: 'pi' },
};

function isProvider(id: string): id is Provider { return Object.hasOwn(harnesses, id); }

function defaultAgent(provider: Provider, catalog?: Catalog): AgentConfig {
  const harness = harnesses[provider];
  return {
    harness: provider, harnessLabel: harness.label, mark: harness.mark,
    model: catalog?.model ?? '',
    modelLabel: catalog?.models.find(model => model.id === catalog.model)?.label ?? 'Default model',
    thinking: catalog?.reasoning ?? undefined,
    fast: catalog?.fast,
  };
}

/** Draft agent configuration and bounded, scoped catalogs for the shared picker. */
@Injectable()
export class WorkStartAgent {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly scope = inject(LeadsStore).scopeId;
  readonly available = !!this.bridge.workStartAgentCatalog;
  private readonly active = signal(false);
  private readonly selected = linkedSignal<Provider | null>(() => { this.scope(); return null; });
  private readonly initial = linkedSignal<Catalog | null>(() => { this.scope(); return null; });
  private readonly catalogs = linkedSignal(() => { this.scope(); return new Map<Provider, Catalog>(); });
  private readonly configs = linkedSignal(() => { this.scope(); return new Map<Provider, AgentConfig>(); });
  private readonly refreshRevision = signal(0);
  readonly provider = computed<Provider>(() => this.selected() ?? this.initial()?.provider ?? 'claude');
  readonly catalog = computed(() => this.catalogs().get(this.provider()));
  readonly agent = computed(() => this.configs().get(this.provider()) ?? defaultAgent(this.provider(), this.catalog()));
  readonly harnesses = computed<readonly AgentHarness[]>(() => LEAD_WORKER_PROVIDERS.map(provider => ({
    ...harnesses[provider],
    models: this.catalogs().get(provider)?.models.map(model => ({
      id: model.id, label: model.label, thinking: model.reasoningEfforts, supportsFastMode: model.supportsFastMode,
    })) ?? [],
  })));
  readonly loading = signal(false);
  readonly error = signal('');
  readonly initializing = computed(() => this.available && !this.selected() && !this.initial() && !this.error());
  readonly preset = computed<LeadAgentPreset>(() => {
    const agent = this.agent();
    return {
      provider: this.provider(),
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.thinking ? { reasoningEffort: agent.thinking } : {}),
      ...(agent.fast !== undefined && this.catalog()?.fastAvailable ? { fastMode: agent.fast } : {}),
    };
  });

  constructor() {
    effect(onCleanup => {
      const scope = this.scope(), selected = this.selected(), revision = this.refreshRevision();
      if (!this.active() || !this.available || !scope) return;
      const cached = untracked(() => selected ? this.catalogs().get(selected) : this.initial());
      const refresh = revision !== this.appliedRefresh;
      this.appliedRefresh = revision;
      if (cached && !refresh) { this.loading.set(false); this.error.set(cached.error ?? ''); return; }
      let current = true;
      onCleanup(() => { current = false; });
      this.loading.set(true);
      this.error.set('');
      void this.read(scope, selected, refresh, () => current);
    });
  }
  private appliedRefresh = 0;

  activate(): () => void {
    this.active.set(true);
    return () => { this.active.set(false); this.loading.set(false); };
  }

  change(agent: AgentConfig): void {
    const provider = agent.harness;
    if (!isProvider(provider)) return;
    if (provider === this.provider()) {
      this.configs.update(values => new Map(values).set(provider, agent));
    } else {
      // Each harness starts with its actual defaults or its previous local
      // selection, rather than the first model in the picker’s rail.
      this.selected.set(provider);
    }
  }

  refresh(): void { this.refreshRevision.update(revision => revision + 1); }

  private async read(scope: string, provider: Provider | null, refresh: boolean, current: () => boolean): Promise<void> {
    const result = await callLead(this.bridge, 'workStartAgentCatalog', scope, {
      ...(provider ? { provider } : {}), ...(refresh ? { refresh: true } : {}),
    });
    if (!current() || !this.active() || this.scope() !== scope || this.selected() !== provider) return;
    this.loading.set(false);
    if (!result.ok) { this.error.set(result.error.message); return; }
    const catalog = result.value;
    if (provider && provider !== catalog.provider) { this.error.set('The machine returned another agent’s models.'); return; }
    if (!provider) this.initial.set(catalog);
    this.catalogs.update(values => new Map(values).set(catalog.provider, catalog));
    this.error.set(catalog.error ?? '');
  }
}
