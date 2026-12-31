import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal } from '@angular/core';
import type { LeadLimits, LeadRole, SessionChatState, SessionChatTarget } from '@elevenex/shared';
import { IconComponent } from '../../ui';
import { PhoneWorkspace } from '../phone-workspace';
import type { StartDraft } from './start-draft';
import { agentPage, currentPreset } from './work-guards';

type Choices = Pick<SessionChatState, 'presets' | 'presetDefault' | 'providers'>;

@Component({
  selector: 'ex-phone-agent-options',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './agent-options.component.html',
  styleUrl: './agent-options.component.css',
})
export class AgentOptionsComponent {
  readonly draft = input.required<StartDraft>();
  readonly projectId = input.required<number>();
  readonly limits = input.required<LeadLimits>();
  readonly disabled = input(false);
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly rules = this.hub.leads.limitRules;
  protected readonly roles: readonly { id: LeadRole; name: string }[] = [
    { id: 'builder', name: 'Builder' }, { id: 'investigator', name: 'Investigator' }, { id: 'verifier', name: 'Verifier' },
  ];
  protected readonly choices = signal<Choices | null>(null);
  protected readonly error = signal('');
  protected readonly loading = signal(false);
  protected readonly defaultAgent = computed(() => {
    const options = this.choices(), id = options?.presetDefault.provider;
    return options?.providers.find(item => item.id === id)?.label ?? id;
  });
  protected readonly outdated = computed(() => {
    const options = this.choices(), agent = this.draft().agent();
    return !!options && !!agent && (agent.kind === 'provider' ? !options.providers.some(item => item.id === agent.id) :
      !currentPreset(agent.preset, options.presets));
  });
  protected readonly stale = computed(() => {
    const options = this.choices(), team = this.draft().team();
    return new Set(this.roles.filter(role => options && this.limits()[role.id] &&
      !currentPreset(team[role.id], options.presets)).map(role => role.id));
  });
  private readonly refresh = signal(0);

  // The preset catalogue is machine-wide, but only returned with a session.
  // Read once on disclosure, prefer this task, never change the selected chat.
  private readonly source = computed<SessionChatTarget | null>(() => {
    const saved = this.draft().pending();
    if (saved?.sessionId && saved.taskId) return { taskId: saved.taskId, sessionId: saved.sessionId };
    const store = this.hub.store, projectId = this.projectId();
    const available = store.taskRows().filter(task => task.state === 'ready');
    const order = [...available.filter(task => task.projectId === projectId), ...available.filter(task => task.projectId !== projectId)];
    for (const task of order) {
      const session = store.conversations().get(task.id)?.rows[0];
      if (session?.taskId === task.id) return { taskId: task.id, sessionId: session.id };
    }
    return null;
  }, { equal: (a, b) => a?.taskId === b?.taskId && a?.sessionId === b?.sessionId });

  constructor() {
    effect(onCleanup => {
      const scope = this.hub.scope(), source = this.source();
      this.refresh();
      this.choices.set(null);
      this.error.set('');
      this.loading.set(false);
      if (!scope || !source) return;
      const controller = new AbortController();
      const current = () => !controller.signal.aborted && this.hub.scope() === scope && source === this.source();
      onCleanup(() => controller.abort());
      this.loading.set(true);
      void agentPage(this.hub.api, scope, source, controller.signal).then(({ state }) => {
        if (!current()) return;
        this.choices.set({ providers: state.providers, presets: state.presets, presetDefault: state.presetDefault });
      }).catch(() => {
        if (current()) this.error.set('Couldn’t load the machine’s agent choices.');
      }).finally(() => { if (current()) this.loading.set(false); });
    });
  }

  protected retry(): void { this.refresh.update(n => n + 1); }

  protected select(key: string): void {
    if (this.disabled()) return;
    const preset = this.choices()?.presets.find(item => key === 'preset-' + item.id);
    const provider = this.choices()?.providers.find(item => key === 'agent-' + item.id);
    if (!key) this.draft().agent.set(null);
    else if (preset) this.draft().agent.set({ kind: 'preset', preset });
    else if (provider) this.draft().agent.set({ kind: 'provider', ...provider });
  }

  protected patch(change: Partial<LeadLimits>): void {
    if (!this.disabled()) this.draft().limits.set({ ...this.limits(), ...change });
  }

  protected limit(key: 'parallel' | 'assignments', field: HTMLInputElement): void {
    this.patch({ [key]: field.value === '' && !field.validity.badInput ? null : field.valueAsNumber });
  }

  protected patchRole(role: LeadRole, value: string): void {
    const preset = this.choices()?.presets.find(item => item.id === value);
    if (this.disabled() || value && !preset) return;
    this.draft().team.update(team => ({ ...team, [role]: preset }));
    this.patch({ [role]: value || null });
  }
}
