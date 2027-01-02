import { computed, signal, type Signal } from '@angular/core';
import type { SessionChatCatalog, StartAgent, StartOptions } from '@elevenex/shared';
import type { AgentConfig, AgentHarness } from '../conversation';
import { chatHarnesses, chatModels, savedPreset, type SavedChatPreset } from '../session-chat/chat-agents';
import type { StartGlimpse } from './start-memory';

const HARNESS = 'harness:';
type Pick = { readonly preset: string } | { readonly agent: StartAgent };

/** Who answers the first message. Until somebody picks, the engine's default does. */
export class StartAgents {
  private readonly picked = signal<Pick | null>(null);
  private readonly catalogs = signal<ReadonlyMap<string, SessionChatCatalog>>(new Map());
  readonly loading = signal(false);

  constructor(private readonly options: Signal<StartOptions | null>, private readonly glimpse: Signal<StartGlimpse>) {}

  private readonly saved = computed(() => this.options()?.presets ?? this.glimpse().presets);
  private readonly defaultId = computed(() => this.options() ? this.options()!.defaultPreset : this.glimpse().defaultPreset);
  /** The usual agent, or the next one if that cannot answer, because nobody is signed in to it for example. */
  private readonly usual = computed(() => {
    const first = this.options()?.catalog?.provider;
    return first && ([first, ...this.options()!.providers.map(row => row.id)].find(id => !this.catalogs().get(id)?.error) ?? first);
  });
  private readonly provider = computed(() => {
    const pick = this.picked();
    return pick && 'agent' in pick ? pick.agent.provider : this.preset()?.provider ?? this.usual();
  });
  private readonly preset = computed(() => {
    const pick = this.picked();
    if (pick && 'agent' in pick) return undefined;
    return this.saved().find(row => row.id === pick?.preset) ?? this.saved().find(row => row.id === this.defaultId());
  });
  readonly catalog = computed(() => this.catalogs().get(this.provider() ?? '') ?? null);
  /** Its models were never read, so the menu cannot offer them yet. */
  readonly missing = computed(() => { const provider = this.provider(); return provider && this.options() && !this.catalogs().has(provider) ? provider : null; });
  readonly harnesses = computed<readonly AgentHarness[]>(() =>
    chatHarnesses(this.options()?.providers ?? [], this.catalog()?.provider, chatModels(this.catalog()?.models ?? [])));

  /** Nobody saved a preset, so there is a small card for each agent. */
  readonly plain = computed(() => !this.saved().length);
  /** One card for each saved preset, or one for each agent of the machine. */
  readonly cards = computed<readonly AgentConfig[]>(() => {
    const presets = this.saved().map((row): SavedChatPreset => savedPreset(row, this.harnesses(), row.id === this.defaultId()));
    return presets.length || !this.options() ? presets : this.harnesses().slice(0, 6).map(row => ({
      id: HARNESS + row.id, preset: row.label, harness: row.id, harnessLabel: '\u00a0', mark: row.mark, model: '', modelLabel: this.catalogs().get(row.id)?.error ? 'Not ready' : '\u00a0' }));
  });
  readonly card = computed(() => {
    const pick = this.picked();
    if (!pick || !('agent' in pick)) return this.preset()?.id ?? (this.saved().length ? '' : HARNESS + (this.provider() ?? ''));
    const { provider, model, reasoning, fast } = pick.agent;
    return this.saved().find(row => row.provider === provider && row.model === model && row.reasoning === reasoning && row.fast === fast)?.id
      ?? (!this.saved().length && !model ? HARNESS + provider : '');
  });
  readonly agent = computed<AgentConfig | undefined>(() => {
    const provider = this.provider(), harness = this.harnesses().find(row => row.id === provider), preset = this.preset();
    if (preset) return savedPreset(preset, this.harnesses(), false);
    if (!provider || !harness) return undefined;
    const pick = this.picked(), catalog = this.catalog(), agent = pick && 'agent' in pick ? pick.agent : null;
    const model = agent?.model ?? catalog?.model ?? '';
    return { harness: provider, harnessLabel: harness.label, mark: harness.mark, model, modelLabel: harness.models.find(row => row.id === model)?.label || model || 'Default model',
      thinking: (agent?.model ? agent.reasoning : agent?.reasoning ?? catalog?.reasoning) ?? undefined, fast: agent?.fast ?? catalog?.fast ?? false };
  });

  choose(id: string): void {
    this.picked.set(id.startsWith(HARNESS) ? { agent: { provider: id.slice(HARNESS.length), model: null, reasoning: null, fast: false } } : { preset: id });
  }
  change(value: AgentConfig): void {
    const moved = value.harness !== this.provider();
    this.picked.set({ agent: { provider: value.harness, model: moved ? null : value.model || null, reasoning: moved ? null : value.thinking ?? null, fast: !moved && !!value.fast } });
  }
  learn(catalog: SessionChatCatalog | null): void {
    if (catalog) this.catalogs.update(known => new Map(known).set(catalog.provider, catalog));
  }
  reset(): void { this.picked.set(null); this.catalogs.set(new Map()); this.loading.set(false); }

  /** What the request says about it. Nothing when the engine's own choice is the one that is shown. */
  request(): { readonly preset?: string; readonly agent?: StartAgent } {
    const pick = this.picked();
    if (pick && 'agent' in pick) return pick;
    const preset = this.preset();
    if (preset) return { preset: preset.id };
    // The default belongs to an agent that is not installed. What is shown instead is sent by name.
    const usual = this.usual(), first = this.options()?.catalog, catalog = this.options()?.defaultPreset ? first : null;
    if (usual && first && usual !== first.provider) return { agent: { provider: usual, model: null, reasoning: null, fast: false } };
    return catalog ? { agent: { provider: catalog.provider, model: catalog.model, reasoning: catalog.reasoning, fast: catalog.fast } } : {};
  }
}
