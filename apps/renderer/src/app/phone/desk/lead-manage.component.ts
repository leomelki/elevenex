import { ChangeDetectionStrategy, Component, computed, input, resource, signal } from '@angular/core';
import type { LeadGoal, LeadRole } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../../ui';
import type { DeskPlan } from './desk-plan';
import type { LimitDraft } from './desk-session';

function numberOf(raw: string): number | null {
  return raw === '' ? null : /^\d+$/.test(raw) ? Number(raw) : NaN;
}

@Component({
  selector: 'ex-phone-lead-manage',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './lead-manage.component.html',
  styleUrls: ['./desk-fields.css', './lead-manage.component.css'],
})
export class LeadManageComponent {
  readonly goal = input.required<LeadGoal>();
  readonly plan = input.required<DeskPlan>();
  protected readonly roles: readonly { key: LeadRole; label: string }[] = [
    { key: 'builder', label: 'Builders' }, { key: 'investigator', label: 'Investigators' }, { key: 'verifier', label: 'Verifiers' },
  ];
  protected readonly rules = computed(() => this.plan().hub.leads.limitRules());
  protected readonly confirmation = signal<{ scope: string; goal: LeadGoal; action: 'pause' | 'undo' } | null>(null);
  protected readonly draft = computed((): LimitDraft => {
    const original = this.goal().limits, defaults = this.rules().defaults;
    return this.plan().place().limits() ?? {
      original, parallel: String(original.parallel ?? defaults.parallel ?? ''),
      assignments: String(original.assignments ?? defaults.assignments ?? ''), options: original,
    };
  });
  protected readonly values = computed(() => {
    const draft = this.draft();
    return { ...draft.options, parallel: numberOf(draft.parallel), assignments: numberOf(draft.assignments) };
  });
  protected readonly changed = computed(() => JSON.stringify(this.draft().original) !== JSON.stringify(this.goal().limits));
  protected readonly dirty = computed(() => JSON.stringify(this.values()) !== JSON.stringify(this.draft().original));
  protected readonly valid = computed(() => this.plan().hub.leads.validLimits(this.values()));

  // A bounded chat opening contains the machine's saved presets. It neither follows nor acknowledges a turn.
  private readonly presetTarget = computed(() => {
    const plan = this.plan(), scope = plan.hub.scope();
    return scope && plan.current() && !plan.outdated() && !this.goal().closed && !plan.finished() ? { scope, target: plan.target() } : undefined;
  }, { equal: (a, b) => a?.scope === b?.scope && a?.target.task === b?.target.task && a?.target.session === b?.target.session });
  protected readonly presets = resource({
    params: this.presetTarget,
    loader: async ({ params, abortSignal }) => {
      const api = this.plan().hub.api, requestId = crypto.randomUUID(), { scope, target } = params;
      const cancel = () => void api.sessionChatCancel(scope, requestId);
      abortSignal.addEventListener('abort', cancel, { once: true });
      try {
        const response = await api.sessionChatRead(scope, { requestId, taskId: target.task, sessionId: target.session });
        if (!response.ok) return { error: response.error.message, items: [] };
        if (response.value.taskId !== target.task || response.value.sessionId !== target.session)
          return { error: 'Couldn’t match these presets to the lead.', items: [] };
        return { error: '', items: response.value.state.presets };
      } finally { abortSignal.removeEventListener('abort', cancel); }
    },
  });
  protected readonly available = computed(() => new Set(this.presets.value()?.items.map(preset => preset.id)));
  protected readonly canSave = computed(() => !this.plan().disabled() && this.plan().limitsKnown() &&
    this.valid() && !this.changed() && this.dirty() && this.roles.every(({ key }) => {
      const id = this.values()[key];
      return !id || id === this.draft().original[key] || this.available().has(id);
    }));

  protected update(change: Partial<LimitDraft>): void {
    this.plan().place().limits.set({ ...this.draft(), ...change });
  }
  protected select(key: LeadRole, value: string): void {
    this.update({ options: { ...this.draft().options, [key]: value || null } });
  }
  protected prepare(action: 'pause' | 'undo'): void {
    const scope = this.plan().hub.scope();
    if (scope) this.confirmation.set({ scope, goal: this.goal(), action });
  }
  protected applyControl(): void {
    const choice = this.confirmation(), plan = this.plan(), goal = this.goal();
    if (!choice || choice.goal.revision !== goal.revision || choice.scope !== plan.hub.scope()) return;
    this.confirmation.set(null);
    void plan.change(goal, choice.action === 'pause' ? { action: 'pause', paused: !choice.goal.paused } : { action: 'undo' });
  }
  protected async save(): Promise<void> {
    if (!this.canSave()) return;
    const plan = this.plan(), place = plan.place(), draft = place.limits();
    if (await plan.change(this.goal(), { action: 'limits', limits: this.values() }) && place.limits() === draft)
      place.limits.set(null);
  }
}
