import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, computed, inject, input, linkedSignal, output, signal, untracked, viewChild } from '@angular/core';
import type { LeadLimits, LeadRole, SessionChatPreset } from '@elevenex/shared';
import { ButtonComponent, DropdownComponent, FoldComponent, IconComponent, KbdComponent, SwitchComponent } from '../ui';
import { LeadStore, type LeadExtra } from './lead.store';

/** What a lead may use, and how a task that is there already gets one. New work begins in the start chat. */
@Component({
  selector:'ex-lead-form', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl:'./lead-form.component.html', styleUrl:'./lead-form.component.css',
  imports: [ButtonComponent, DropdownComponent, FoldComponent, IconComponent, KbdComponent, SwitchComponent],
})
export class LeadFormComponent {
  protected readonly leads = inject(LeadStore);
  readonly form = input.required<LeadExtra>();
  readonly presets = input<readonly SessionChatPreset[]>([]);
  readonly leaving = output<void>();
  protected readonly mac = /Mac/i.test(navigator.userAgent);
  protected readonly titles: Readonly<Record<LeadExtra, string>> = { limits: 'Agents and limits', promote: 'Give this task to a lead' };
  protected readonly roles: readonly { readonly id: LeadRole; readonly name: string }[] = [
    { id: 'builder', name: 'Building' }, { id: 'investigator', name: 'Research' }, { id: 'verifier', name: 'Checking' }];
  protected readonly showLimits = signal(false);
  protected readonly options = computed(() => [{ id:'', label: this.leads.choosesAgents() ? 'Lead chooses' : 'Session default' }, ...this.presets().map(p => ({ id:p.id, label:p.name, detail:p.modelLabel }))]);
  protected readonly key = computed(() => [this.form(), this.leads.workspace.selected()?.taskId].join('-'));
  protected readonly brief = linkedSignal({ source:this.key, computation: key => this.leads.draft(key) });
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
  protected readonly valid = computed(() => !this.leads.disabled() && (this.form() === 'limits' || !!this.brief().trim()) && this.validLimits());
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  private readonly slots = viewChild<ElementRef<HTMLInputElement>>('slots');
  constructor() { afterNextRender(() => (this.field()?.nativeElement ?? this.slots()?.nativeElement)?.focus()); }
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
  protected cancel() { this.leaving.emit(); this.leads.extra.set(null); }
  protected async submit() {
    if (!this.valid()) return;
    const key = this.key();
    if (this.form() === 'promote') await this.leads.promote(this.brief().trim(), this.limits());
    else if (await this.leads.command({ action: 'limits', limits: this.limits() }) && this.key() === key) this.cancel();
  }
}
