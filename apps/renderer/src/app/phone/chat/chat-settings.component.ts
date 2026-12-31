import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, effect, inject, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import type { SessionChatState } from '@elevenex/shared';
import { sameBackendData } from '../../backend/same-backend-data';
import { AgentMarkComponent } from '../../conversation';
import { SessionChatModels } from '../../session-chat/session-chat-models';
import { nextUsageChange, sessionModelLimits, sessionPlanUsage } from '../../session-chat/session-chat-usage';
import { ButtonComponent, ContextMeterComponent, IconComponent } from '../../ui';
import { ChatSession, permissionName } from './chat-session';

interface ModeChange { readonly provider: string; readonly from: string | null; readonly to: string; }

function permissionDetail(mode: string, provider: string): string {
  switch (mode) {
    case 'default': return 'Ask before protected actions.';
    case 'acceptEdits': case 'accept-edits': return 'Allow edits without asking.';
    case 'bypassPermissions': return 'Allow actions without permission prompts.';
    case 'auto': return provider === 'antigravity' ? 'Allow edits and routine commands automatically.' : 'Use the agent’s automatic permission policy.';
    case 'plan': return 'Read and propose changes.';
    case 'dontAsk': return 'Deny actions that require permission.';
    default: return 'Use this agent’s permission policy.';
  }
}

@Component({
  selector: 'ex-phone-chat-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, ButtonComponent, ContextMeterComponent, IconComponent],
  templateUrl: './chat-settings.component.html',
  styleUrls: ['./panel-content.css', './chat-settings.component.css'],
})
export class ChatSettingsComponent {
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  private readonly modes = viewChild<ElementRef<HTMLElement>>('modes');
  protected readonly catalog = new SessionChatModels(this.session.client);
  protected readonly permissionName = permissionName;
  protected readonly permissionDetail = permissionDetail;
  private readonly permissions = computed(() => {
    const target = this.session.connected(), state = this.chat.state();
    return target && state ? [target.scopeId, state.provider, state.permissionMode, state.plan, state.permissionModes] : null;
  }, { equal: sameBackendData });
  protected readonly pendingMode = linkedSignal({
    source: this.permissions, computation: (): ModeChange | null => null,
  });
  protected readonly query = signal('');
  protected readonly provider = computed(() => this.chat.state()?.provider);
  private readonly needsDiscovery = computed(() => !this.chat.state()?.models.length);
  protected readonly models = computed(() => {
    const catalog = this.catalog.value();
    const models = this.chat.state()?.models;
    return models?.length ? models : catalog && catalog.provider === this.provider() ? catalog.models : [];
  });
  protected readonly filtered = computed(() => {
    const q = this.query().trim().toLocaleLowerCase();
    return this.models().filter(item => item.id === this.chat.state()?.model ||
      (item.label + ' ' + item.id).toLocaleLowerCase().includes(q));
  });
  protected readonly model = computed(() => this.models().find(item => item.id === this.chat.state()?.model));
  protected readonly efforts = computed(() => this.model()?.reasoningEfforts ?? []);
  protected readonly canFast = computed(() => !!this.chat.state()?.controls.fast &&
    (this.chat.state()?.fast || this.model()?.supportsFastMode === true));
  private readonly clock = signal(Date.now());
  protected readonly limits = computed(() => sessionModelLimits(this.chat.state()?.modelQuota, this.clock()));
  protected readonly usage = computed(() => sessionPlanUsage(this.chat.state()?.planUsage, this.clock()));
  protected readonly available = computed(() => this.session.writable() && !this.session.blocked() && !this.session.decision());

  constructor() {
    effect(() => {
      const current = this.session.connected(), provider = this.provider(), needed = this.needsDiscovery();
      untracked(() => {
        if (!current || !provider) this.catalog.reset();
        else if (needed) this.catalog.show(current, provider);
      });
    });
    effect(onCleanup => {
      const state = this.chat.state(), when = nextUsageChange(state?.planUsage, state?.modelQuota, this.clock());
      if (!when) return;
      const timer = setTimeout(() => this.clock.set(Date.now()), Math.max(1000, Math.min(when - Date.now(), 2_000_000_000)));
      onCleanup(() => clearTimeout(timer));
    });
    inject(DestroyRef).onDestroy(() => this.catalog.reset());
  }

  showModes(): void {
    const heading = this.modes()?.nativeElement;
    heading?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
    heading?.focus({ preventScroll: true });
  }

  protected refresh(): void {
    const target = this.session.connected(), provider = this.provider();
    if (target && provider) void this.catalog.load(target, provider, true);
  }

  protected select(key: 'provider' | 'model' | 'reasoning' | 'permissionMode', field: HTMLSelectElement, state: SessionChatState): void {
    const next = field.value;
    // Keep confirmed values visible while the stream acknowledges the choice.
    field.value = state[key] ?? '';
    if (key === 'permissionMode') this.pendingMode.set(null);
    if (!this.available() || (state[key] ?? '') === next || state !== this.chat.state()) return;
    switch (key) {
      case 'provider':
        if (state.providerLocked || !state.providers.some(item => item.id === next)) return;
        this.catalog.reset();
        this.query.set('');
        this.pendingMode.set(null);
        void this.session.perform({ type: 'provider', expectedProvider: state.provider, provider: next });
        break;
      case 'model':
        if (!next || this.models().some(item => item.id === next)) void this.session.perform({ type: 'model', model: next || null });
        break;
      case 'reasoning':
        if (state.controls.reasoning && (!next || this.efforts().includes(next))) {
          void this.session.perform({ type: 'reasoning', effort: next || null });
        }
        break;
      case 'permissionMode':
        if (state.permissionModes.includes(next)) this.pendingMode.set({ provider: state.provider, from: state.permissionMode, to: next });
        break;
    }
  }

  protected applyMode(): void {
    const next = this.pendingMode(), state = this.chat.state();
    this.pendingMode.set(null);
    if (!next || !this.available() || !state || state.plan || state.provider !== next.provider || state.permissionMode !== next.from ||
        !state.permissionModes.includes(next.to)) return;
    void this.session.perform({ type: 'permission-mode', mode: next.to });
  }

  protected toggle(type: 'plan' | 'fast', state: SessionChatState): void {
    if (!this.available() || state !== this.chat.state() || !state.controls[type] || type === 'fast' && !this.canFast()) return;
    void this.session.perform({ type, enabled: !state[type] });
  }
}
