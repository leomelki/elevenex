import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, computed, effect, inject, input, linkedSignal, signal, viewChild } from '@angular/core';
import type { LeadLimits, LeadRole, SessionChatPreset, WorkspaceRepository } from '@elevenex/shared';
import { ButtonComponent, DropdownComponent, EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, SegmentedComponent, StatusGlyphComponent, SwitchComponent, type SegmentOption } from '../ui';
import { finished } from './lead-view';
import { LeadStore, initialLimits, type LeadExtra, type StartPhase } from './lead.store';

/** Several parts, or more than a sentence or two, is worth somebody who coordinates. */
const SEVERAL = /\b(and then|integrate|migrate|across|rollout|redesign|end to end)\b|\n\s*\S|.{140}|(?:,[^,]+){2}/i;

@Component({
  selector:'ex-lead-form', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl:'./lead-form.component.html', styleUrl:'./lead-form.component.css',
  imports: [ButtonComponent, DropdownComponent, EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, SegmentedComponent, StatusGlyphComponent, SwitchComponent],
})
export class LeadFormComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly workspace = this.leads.workspace;
  readonly form = input.required<'new' | LeadExtra>();
  readonly presets = input<readonly SessionChatPreset[]>([]);
  protected readonly mac = /Mac/i.test(navigator.userAgent);
  protected readonly titles: Readonly<Record<LeadExtra, string>> = { limits: 'What the lead may do by itself', promote: 'Give this task to a lead', subtask: 'Add a task' };
  protected readonly phases: Readonly<Record<StartPhase, string>> = { branch: 'Creating its branch', workspace: 'Setting up a workspace', brief: 'Handing over the brief' };
  protected readonly types = [
    { goal: false, name: 'One task', detail: 'One agent, one conversation. Best for a contained change.' },
    { goal: true, name: 'A goal with a lead', detail: 'Split into tasks, worked on in parallel, checked by another agent.' },
  ] as const;
  protected readonly owners: readonly SegmentOption[] = [{ id: 'lead', label: 'The lead assigns it' }, { id: 'me', label: 'I do' }];
  protected readonly roles: readonly { readonly id: LeadRole; readonly name: string }[] = [
    { id: 'builder', name: 'Builds with' }, { id: 'investigator', name: 'Looks into with' }, { id: 'verifier', name: 'Checks with' }];
  protected readonly showLimits = signal(false);
  protected readonly open = computed(() => this.leads.goal()?.workers.filter(worker => !finished(worker)) ?? []);
  protected readonly label = computed(() => this.leads.phase() ? 'Starting' : this.form() === 'limits' ? 'Save' : this.form() === 'subtask' ? 'Add task' : this.goal() ? 'Make a plan' : 'Start task');
  protected readonly options = computed(() => [{ id:'', label:'Session default' }, ...this.presets().map(p => ({ id:p.id, label:p.name, detail:p.modelLabel }))]);
  protected readonly projects = computed(() => this.workspace.projects().map(p => ({ id:p.id, label:p.name })));
  protected readonly project = linkedSignal(() => this.workspace.selectedProject()?.id.toString() ?? this.projects()[0]?.id ?? '');
  protected readonly repositories = signal<readonly WorkspaceRepository[]>([]);
  protected readonly repos = computed(() => this.repositories().map(r => ({ id:String(r.id), label:r.name, detail:r.path })));
  protected readonly repo = linkedSignal(() => this.repos()[0]?.id ?? '');
  protected readonly key = computed(() => [this.form(), this.form() === 'new' ? this.project() : this.workspace.selected()?.taskId].join('-'));
  protected readonly brief = linkedSignal({ source:this.key, computation: key => this.leads.draft(key) });
  protected readonly choice = signal<boolean | null>(null);
  protected readonly goal = computed(() => this.form() === 'promote' || (this.choice() ?? SEVERAL.test(this.brief().trim())));
  protected readonly limits = linkedSignal<LeadLimits>(() => this.form() === 'limits' ? this.leads.goal()?.limits ?? initialLimits : initialLimits);
  protected readonly mine = signal(false);
  protected readonly after = signal<readonly number[]>([]);
  protected readonly scope = signal('');
  protected readonly valid = computed(() => {
    const { parallel, assignments } = this.limits();
    return !this.leads.disabled() && (this.form() !== 'new' || !!this.repo()) && (this.form() === 'limits' || !!this.brief().trim()) &&
      Number.isInteger(parallel) && parallel > 0 && parallel <= 12 && Number.isInteger(assignments) && assignments >= 1 && assignments <= 200;
  });
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  constructor() {
    afterNextRender(() => this.field()?.nativeElement.focus());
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
  protected toggle(task: number) { this.after.update(a => a.includes(task) ? a.filter(id => id !== task) : [...a, task]); }
  protected step(limit: 'parallel' | 'assignments', by: number): void {
    const most = limit === 'parallel' ? 12 : 200;
    this.patch({ [limit]: Math.max(1, Math.min(most, (this.limits()[limit] || 0) + by)) });
  }
  protected keyed(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.isComposing || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault(); event.stopPropagation();
    void this.submit();
  }
  protected leave(event: Event): void { event.preventDefault(); event.stopPropagation(); this.cancel(); }
  protected cancel() { this.leads.extra.set(null); this.leads.creating.set(false); }
  protected async submit() {
    if (!this.valid()) return;
    const brief = this.brief().trim(), key = this.key();
    switch (this.form()) {
      case 'new':
        if (await this.leads.start(+this.repo(), brief, this.goal(), this.limits())) this.leads.write(key,'');
        break;
      case 'promote': await this.leads.promote(brief, this.limits()); break;
      case 'limits': await this.leads.command({action:'limits', limits:this.limits()}); break;
      case 'subtask': {
        const scope = this.scope().split(',').map(p => p.trim()).filter(Boolean);
        const receipt = await this.leads.command({ action:'add', name:Array.from(brief.split('\n')[0] ?? '').slice(0,60).join(''), group:'Requested', role:'builder',
          brief, after:this.after(), scope:scope.length ? scope : ['.'], mine:this.mine() });
        if (receipt) this.leads.write(key,'');
        break;
      }
    }
  }
}
