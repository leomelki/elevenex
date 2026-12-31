import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, linkedSignal, signal } from '@angular/core';
import type { SessionChatPreset, SessionChatState } from '@elevenex/shared';
import { AgentMarkComponent } from '../../conversation';
import { ButtonComponent, IconComponent } from '../../ui';
import { ChatSession } from './chat-session';
import type { PresetForm as Form, PresetMix as Mix, PresetUndo as Undo } from './chat-writing';

function mix({ provider, model, reasoning, fast }: Mix): Mix { return { provider, model, reasoning, fast }; }
function matches(a: Mix, b: Mix): boolean {
  return a.provider === b.provider && a.model === b.model && a.reasoning === b.reasoning && a.fast === b.fast;
}

@Component({
  selector: 'ex-phone-chat-presets',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, ButtonComponent, IconComponent],
  templateUrl: './chat-presets.component.html',
  styleUrl: './panel-content.css',
})
export class ChatPresetsComponent {
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  protected readonly form = computed(() => this.session.writing()?.preset());
  // Recover the typed name across navigation, never the confirmation step.
  private readonly scope = computed(() => this.session.connected()?.scopeId);
  protected readonly confirm = linkedSignal<string | undefined, 'delete' | 'default' | null>({
    source: this.scope, computation: () => null,
  });
  protected readonly composing = signal(false);
  protected readonly undo = computed(() => this.session.writing()?.undo());
  protected readonly locked = computed(() => !this.session.writable() || this.session.blocked() || !!this.session.decision());
  protected readonly selected = computed(() => {
    const state = this.chat.state();
    const matching = state?.presets.filter(item => matches(item, state));
    return matching?.find(item => item.id === this.chat.preferredPresetId())?.id ?? matching?.[0]?.id;
  });
  protected readonly stale = computed(() => {
    const form = this.form(), state = this.chat.state();
    return !state || !form || form.revision !== state.presetDefault.revision || !matches(form.initial, state);
  });
  protected readonly duplicate = computed(() => {
    const form = this.form();
    return !!form && this.chat.state()?.presets.some(item => item.id !== form.id &&
      item.name.toLocaleLowerCase() === form.name.trim().toLocaleLowerCase());
  });
  private readonly destroy = inject(DestroyRef);

  protected describe(preset: Mix): string {
    const agent = this.chat.state()?.providers.find(item => item.id === preset.provider)?.label;
    const label = 'modelLabel' in preset && typeof preset.modelLabel === 'string' ? preset.modelLabel : '';
    return [agent || preset.provider, label || preset.model || 'Default model', preset.reasoning, preset.fast ? 'Fast' : ''].filter(Boolean).join(' · ');
  }

  protected start(state: SessionChatState, preset?: SessionChatPreset): void {
    if (this.locked() || this.form() || state !== this.chat.state()) return;
    this.confirm.set(null);
    this.session.writing()?.preset.set({ preset, id: preset?.id ?? crypto.randomUUID(), initial: mix(state), name: preset?.name ?? '',
      revision: state.presetDefault.revision, useCurrent: !preset });
  }

  protected change(patch: Partial<Pick<Form, 'name' | 'useCurrent'>>): void {
    if (!this.confirm() && !this.locked()) this.session.writing()?.preset.update(form => form && { ...form, ...patch });
  }

  protected cancel(): void {
    this.confirm.set(null);
    this.session.writing()?.preset.set(null);
  }

  protected async use(preset: SessionChatPreset, state: SessionChatState): Promise<void> {
    if (this.locked() || state.providerLocked && preset.provider !== state.provider ||
        this.chat.state()?.presetDefault.revision !== state.presetDefault.revision) return;
    const ok = await this.session.perform({ type: 'preset', id: preset.id, expectedProvider: state.provider,
      expectedMix: { model: state.model, reasoning: state.reasoning, fast: state.fast, revision: state.presetDefault.revision } });
    if (ok && !this.destroy.destroyed) {
      this.chat.preferPreset(preset.id);
      this.session.open({ kind: 'settings' });
    }
  }

  protected move(state: SessionChatState, index: number, step: number): void {
    const ids = state.presets.map(row => row.id);
    if (this.locked() || index + step < 0 || index + step >= ids.length) return;
    ids.splice(index + step, 0, ...ids.splice(index, 1));
    void this.session.perform({ type: 'preset-reorder', ids, expectedRevision: state.presetDefault.revision });
  }

  protected async save(form: Form): Promise<void> {
    if (this.confirm() || this.locked() || this.stale() || this.form() !== form || this.duplicate() || this.composing() || !form.name.trim()) return;
    const selected = form.useCurrent || !form.preset ? form.initial : form.preset;
    const fields = { id: form.id, name: form.name.trim(), ...mix(selected) };
    const ok = await this.session.perform(form.preset
      ? { type: 'preset-update', ...fields, expectedRevision: form.revision }
      : { type: 'save-preset', ...fields, expectedProvider: form.initial.provider });
    if (!ok || this.destroy.destroyed) return;
    if (!form.preset) this.chat.preferPreset(form.id);
    this.cancel();
    this.session.notify('Preset saved.');
  }

  protected async default(form: Form): Promise<void> {
    if (this.locked() || this.stale() || this.confirm() !== 'default' || this.form() !== form) return;
    const ok = await this.session.perform({ type: 'preset-default', id: form.id, expectedProvider: form.initial.provider,
      expectedRevision: form.revision });
    if (!ok || this.destroy.destroyed) return;
    const change = this.chat.defaultChange();
    if (change) this.session.writing()?.undo.set({ type: 'preset-default-restore', expectedRevision: change.after.revision,
      provider: change.before.provider, defaultIds: change.before.defaultIds });
    this.chat.preferPreset(form.id);
    this.cancel();
  }

  protected async remove(form: Form): Promise<void> {
    const previous = this.chat.state()?.presetDefault, preset = form.preset;
    if (!previous || !preset || this.locked() || this.stale() || this.confirm() !== 'delete' || this.form() !== form) return;
    const ok = await this.session.perform({ type: 'preset-delete', id: preset.id, expectedRevision: form.revision });
    if (!ok || this.destroy.destroyed) return;
    const receipt = this.chat.presetRemoval();
    if (receipt) this.session.writing()?.undo.set({ type: 'preset-restore', ...mix(preset), id: preset.id, name: preset.name,
      expectedRevision: receipt.revision, position: receipt.position, defaultIds: previous.defaultIds,
      defaultProvider: previous.provider });
    this.cancel();
  }

  protected async restore(action: Undo): Promise<void> {
    if (this.undo() === action && action.expectedRevision === this.chat.state()?.presetDefault.revision &&
        await this.session.perform(action) && !this.destroy.destroyed) this.session.writing()?.undo.set(null);
  }
}
