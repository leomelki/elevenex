import { computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { LEAD_HOST_PROVIDERS, LEAD_WORKER_PROVIDERS, type LeadAgentPreset, type LeadResult } from '@elevenex/shared';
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
  antigravity: { id: 'antigravity', label: 'Antigravity', mark: 'Ag' },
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
export class WorkStartAgent {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly scope = inject(LeadsStore).scopeId;
  readonly available = !!this.bridge.workStartAgentCatalog;
  private readonly selected = linkedSignal<Provider | null>(() => { this.scope(); return null; });
  private readonly initial = linkedSignal<Catalog | null>(() => { this.scope(); return null; });
  private readonly catalogs = linkedSignal(() => { this.scope(); return new Map<Provider, Catalog>(); });
  private readonly configs = linkedSignal(() => { this.scope(); return new Map<Provider, AgentConfig>(); });
  private readonly refreshRevision = signal(0);
  private readonly advertisedHosts = linkedSignal<Catalog['leadProviders']>(() => { this.scope(); return undefined; });
  readonly defaultProvider = computed<Provider>(() => this.initial()?.provider ?? 'claude');
  readonly defaultHarnessLabel = computed(() => harnesses[this.defaultProvider()].label);
  private readonly providers = computed(() => this.preferredLeadProvider
    ? this.advertisedHosts() ?? ['codex'] as const
    : LEAD_WORKER_PROVIDERS.filter(provider => provider !== 'antigravity' ||
      this.initial()?.leadProviders?.includes('antigravity')));
  readonly hostProvider = computed(() => {
    const preference = this.selected() ?? this.preferredLeadProvider?.();
    return LEAD_HOST_PROVIDERS.find(provider => provider === preference && this.providers().some(id => id === provider)) ?? 'codex';
  });
  readonly provider = computed<Provider>(() => this.preferredLeadProvider ? this.hostProvider() : this.selected() ?? this.defaultProvider());
  readonly catalog = computed(() => this.catalogs().get(this.provider()));
  readonly agent = computed(() => this.configs().get(this.provider()) ?? defaultAgent(this.provider(), this.catalog()));
  readonly harnesses = computed<readonly AgentHarness[]>(() => this.providers().map(provider => ({
    ...harnesses[provider],
    models: this.catalogs().get(provider)?.models.map(model => ({
      id: model.id, label: model.label, thinking: model.reasoningEfforts, supportsFastMode: model.supportsFastMode,
    })) ?? [],
  })));
  readonly loading = signal(false);
  readonly error = signal('');
  readonly defaultInitializing = computed(() => this.available && !this.initial() && !this.error());
  readonly initializing = computed(() => this.available && !this.catalog() && !this.error());
  private readonly supportsTuning = computed(() => !this.preferredLeadProvider || this.catalog()?.leadSettings === true);
  readonly reasoningAvailable = computed(() => this.supportsTuning() && this.catalog()?.reasoningAvailable === true);
  readonly fastAvailable = computed(() => this.supportsTuning() && this.catalog()?.fastAvailable === true &&
    this.catalog()?.models.some(model => model.id === this.agent().model && model.supportsFastMode) === true);
  readonly settings = computed<Omit<LeadAgentPreset, 'provider'>>(() => {
    const agent = this.agent();
    return {
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.thinking && this.reasoningAvailable() ? { reasoningEffort: agent.thinking } : {}),
      ...(this.supportsTuning() && this.catalog()?.fastAvailable && agent.fast !== undefined
        ? { fastMode: this.fastAvailable() && agent.fast }
        : {}),
    };
  });

  constructor(private readonly active: () => boolean, private readonly preferredLeadProvider?: () => Provider) {
    effect(onCleanup => {
      if (!this.active()) {
        this.loading.set(false);
        return;
      }
      const scope = this.scope(), selected = this.preferredLeadProvider ? this.hostProvider() : this.selected(), revision = this.refreshRevision();
      if (!this.available || !scope) return;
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

  change(agent: AgentConfig): void {
    const provider = agent.harness;
    if (!isProvider(provider) || !this.providers().some(id => id === provider)) return;
    if (provider === this.provider()) {
      const model = this.catalog()?.models.find(model => model.id === agent.model);
      const config = model && !model.supportsFastMode ? { ...agent, fast: false } : agent;
      this.configs.update(values => new Map(values).set(provider, config));
    } else {
      // Each harness starts with its actual defaults or its previous local
      // selection, rather than the first model in the picker’s rail.
      this.selected.set(provider);
    }
  }

  /** Starts from an existing lead's agent. Without a saved model the catalog default applies. */
  restore(preset: LeadAgentPreset): void {
    this.selected.set(null);
    const harness = harnesses[preset.provider];
    this.configs.set(preset.model
      ? new Map([[preset.provider, {
        harness: preset.provider, harnessLabel: harness.label, mark: harness.mark, model: preset.model,
        ...(preset.reasoningEffort ? { thinking: preset.reasoningEffort } : {}),
        ...(preset.fastMode !== undefined ? { fast: preset.fastMode } : {}),
      }]])
      : new Map());
  }

  refresh(): void { this.refreshRevision.update(revision => revision + 1); }

  private async read(scope: string, provider: Provider | null, refresh: boolean, current: () => boolean): Promise<void> {
    const result = await callLead(this.bridge, 'workStartAgentCatalog', scope, {
      ...(provider ? { provider } : {}), ...(refresh ? { refresh: true } : {}),
    });
    if (!current() || !this.active() || this.scope() !== scope ||
        (this.preferredLeadProvider ? this.hostProvider() : this.selected()) !== provider) return;
    this.loading.set(false);
    if (!result.ok) { this.error.set(result.error.message); return; }
    const catalog = result.value;
    if (provider && provider !== catalog.provider) { this.error.set('The machine returned another agent’s models.'); return; }
    if (!provider) this.initial.set(catalog);
    this.catalogs.update(values => new Map(values).set(catalog.provider, catalog));
    this.error.set(catalog.error ?? '');
    if (this.preferredLeadProvider) this.advertisedHosts.set(catalog.leadProviders);
  }
}
