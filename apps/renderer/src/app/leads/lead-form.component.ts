import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, computed, effect, inject, input, linkedSignal, output, signal, untracked, viewChild } from '@angular/core';
import type { LeadLimits, LeadRole, SessionChatPreset, WorkspaceRepository } from '@elevenex/shared';
import { ButtonComponent, DropdownComponent, EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, StatusGlyphComponent, SwitchComponent } from '../ui';
import { LeadStore, type LeadExtra, type StartPhase } from './lead.store';

/** Several parts, or more than a sentence or two, is worth somebody who coordinates. */
const SEVERAL = /\b(and then|integrate|migrate|across|rollout|redesign|end to end)\b|\n\s*\S|.{140}|(?:,[^,]+){2}/i;

@Component({
  selector:'ex-lead-form', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl:'./lead-form.component.html', styleUrl:'./lead-form.component.css',
  imports: [ButtonComponent, DropdownComponent, EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, StatusGlyphComponent, SwitchComponent],
})
export class LeadFormComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly workspace = this.leads.workspace;
  readonly form = input.required<'new' | LeadExtra>();
  readonly presets = input<readonly SessionChatPreset[]>([]);
  readonly leaving = output<void>();
  protected readonly mac = /Mac/i.test(navigator.userAgent);
  protected readonly titles: Readonly<Record<LeadExtra, string>> = { limits: 'Agents and limits', promote: 'Give this task to a lead' };
  protected readonly phases: Readonly<Record<StartPhase, string>> = { branch: 'Creating its branch', workspace: 'Setting up a workspace', brief: 'Handing over the brief' };
  protected readonly types = [
    { goal: false, name: 'One task', detail: 'One agent, one conversation. Best for a contained change.' },
    { goal: true, name: 'A goal with a lead', detail: 'Split into tasks, worked on in parallel, checked by another agent.' },
  ] as const;
  protected readonly roles: readonly { readonly id: LeadRole; readonly name: string }[] = [
    { id: 'builder', name: 'Building' }, { id: 'investigator', name: 'Research' }, { id: 'verifier', name: 'Checking' }];
  protected readonly showLimits = signal(false);
  protected readonly label = computed(() => this.leads.phase() ? 'Starting' : this.form() === 'limits' ? 'Save' : this.goal() ? 'Make a plan' : 'Start task');
  protected readonly options = computed(() => [{ id:'', label: this.leads.choosesAgents() ? 'Lead chooses' : 'Session default' }, ...this.presets().map(p => ({ id:p.id, label:p.name, detail:p.modelLabel }))]);
  protected readonly projects = computed(() => this.workspace.projects().map(p => ({ id:p.id, label:p.name })));
  protected readonly project = linkedSignal({
    source: computed(() => this.workspace.selectedProject()?.id.toString() ?? this.projects()[0]?.id ?? ''),
    computation: id => id,
  });
  protected readonly repositories = signal<readonly WorkspaceRepository[]>([]);
  protected readonly repos = computed(() => this.repositories().map(r => ({ id:String(r.id), label:r.name, detail:r.path })));
  protected readonly repo = linkedSignal(() => this.repos()[0]?.id ?? '');
  protected readonly key = computed(() => [this.form(), this.form() === 'new' ? this.project() : this.workspace.selected()?.taskId].join('-'));
  protected readonly brief = linkedSignal({ source:this.key, computation: key => this.leads.draft(key) });
  protected readonly choice = signal<boolean | null>(null);
  protected readonly goal = computed(() => this.form() === 'promote' || (this.choice() ?? SEVERAL.test(this.brief().trim())));
  // A background progress report must not erase a limit being edited.
  protected readonly limits = linkedSignal<{ key: string; defaults: LeadLimits }, LeadLimits>({
    source: () => ({ key: this.key(), defaults: this.leads.limitRules().defaults }),
    computation: ({ key, defaults }, previous) => {
      if (previous?.source.key === key) {
        const draft = previous.value;
        return { ...draft, parallel: draft.parallel ?? defaults.parallel, assignments: draft.assignments ?? defaults.assignments };
      }
      return untracked(() => this.form() === 'limits' ? this.leads.goal()?.limits ?? defaults : defaults);
    },
  });
  protected readonly validLimits = computed(() => this.leads.validLimits(this.limits()));
  protected readonly limitSummary = computed(() => {
    if (!this.validLimits()) return 'Check limits';
    const limits = this.limits(), { parallel, assignments } = limits, pinned = this.roles.filter(role => limits[role.id]).length;
    return [pinned && pinned + ' pinned', parallel && parallel + ' at a time', assignments && assignments + ' in total'].filter(Boolean).join(' · ') || this.options()[0]!.label;
  });
  protected readonly valid = computed(() => {
    return !this.leads.disabled() && !this.leads.phase() && (this.form() !== 'new' || !!this.repo()) && (this.form() === 'limits' || !!this.brief().trim()) &&
      (this.form() === 'new' && !this.goal() || this.validLimits());
  });
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  private readonly slots = viewChild<ElementRef<HTMLInputElement>>('slots');
  constructor() {
    afterNextRender(() => (this.field()?.nativeElement ?? this.slots()?.nativeElement)?.focus());
    effect(onCleanup => {
      if (this.form() !== 'new') return;
      const project = +this.project();
      this.repositories.set([]);
      let active = true;
      if (project) void this.leads.repositories(project).then(rows => { if (active) this.repositories.set(rows); });
      onCleanup(() => { active = false; });
    });
  }
  protected update(text: string) { this.brief.set(text); this.leads.write(this.key(), text); }
  protected patch(change: Partial<LeadLimits>) { this.limits.update(l => ({ ...l, ...change })); }
  protected preset(role: LeadRole, id: string) { this.patch({ [role]:id || null }); }
  protected setLimit(key: 'parallel' | 'assignments', field: HTMLInputElement): void {
    this.patch({ [key]: field.value === '' && !field.validity.badInput ? null : field.valueAsNumber });
  }
  protected keyed(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.isComposing || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault(); event.stopPropagation();
    void this.submit();
  }
  protected leave(event: Event): void { event.preventDefault(); event.stopPropagation(); this.cancel(); }
  protected cancel() { this.leaving.emit(); this.leads.extra.set(null); this.leads.creating.set(false); }
  protected async submit() {
    if (!this.valid()) return;
    const brief = this.brief().trim(), key = this.key();
    switch (this.form()) {
      case 'new':
        if (await this.leads.start(+this.repo(), brief, this.goal(), this.limits())) this.leads.write(key,'');
        break;
      case 'promote': await this.leads.promote(brief, this.limits()); break;
      case 'limits':
        if (await this.leads.command({ action: 'limits', limits: this.limits() }) && this.key() === key) this.cancel();
        break;
    }
  }
}
