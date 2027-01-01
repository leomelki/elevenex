import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { LeadGoal, SessionChatPreset, TaskArtefactAddress } from '@elevenex/shared';
import { CdkMenuTrigger } from '@angular/cdk/menu';
import { AgentMarkComponent } from '../conversation';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, DropdownItemComponent, DropdownMenuComponent, EaseSwapComponent, FoldComponent, ModalLayerComponent, IconButtonComponent, IconComponent, KbdComponent, SegmentedComponent, SkeletonComponent, StatusGlyphComponent, TooltipDirective, type SegmentOption } from '../ui';
import { LeadAnswerComponent } from './lead-answer.component';
import { GoalRingComponent } from './goal-ring.component';
import { PHASE_LABELS, working } from './goal-view';
import { LiveClockComponent } from './live-clock.component';
import { LeadFormComponent } from './lead-form.component';
import { LeadQuestionComponent } from './lead-question.component';
import { LeadResultComponent } from './lead-result.component';
import { ArriveDirective, TravelToDirective } from './lead-travel';
import { LeadStore, type LeadExtra, type LeadTab } from './lead.store';

interface ClosureChoice { readonly goal: LeadGoal; readonly remote: string | null }

/** The lead and its workers share the regular chat and panel navigation. */
@Component({
  selector: 'ex-lead-place',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-place.component.html',
  styleUrls: ['./lead-scroll.css', './lead-place.component.css'],
  imports: [ArriveDirective, ButtonComponent, FoldComponent, IconButtonComponent, IconComponent, KbdComponent, SegmentedComponent, SkeletonComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent,
    LeadAnswerComponent, AgentMarkComponent, CdkMenuTrigger, DropdownItemComponent, DropdownMenuComponent, EaseSwapComponent, ModalLayerComponent, GoalRingComponent, LiveClockComponent, LeadFormComponent, LeadQuestionComponent, LeadResultComponent, TravelToDirective],
  host: { '[class.opening]': 'opening()', '[style.--hue]': 'hue()' },
})
export class LeadPlaceComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly workspace = this.leads.workspace;
  readonly presets = input<readonly SessionChatPreset[]>([]);
  readonly changes = output<void>();
  readonly progressRequested = output<void>();
  readonly ask = output<string>();
  readonly trial = output<TaskArtefactAddress>();
  readonly panelToggle = output<void>();
  readonly panelOpen = input(false);
  protected readonly phases = PHASE_LABELS;
  protected readonly view = this.leads.view;
  protected readonly busy = computed(() => working(this.view().phase));
  protected readonly faces = computed(() => [...new Set([...this.leads.live().values()]
    .flatMap(row => row.status === 'running' && row.harness ? [row.harness] : []))].slice(0, 3));
  private readonly goalId = computed(() => this.leads.lead() ? this.workspace.scopeId() + '/' + this.view().task : null);
  protected readonly record = linkedSignal({ source: this.goalId, computation: () => false });
  protected readonly confirmation = linkedSignal({ source: this.goalId, computation: (): ClosureChoice | null => null });
  protected readonly retained = linkedSignal<ClosureChoice | null, ClosureChoice | null>({ source: this.confirmation,
    computation: (next, previous) => next ?? previous?.value ?? null });
  protected readonly changed = computed(() => {
    const choice = this.confirmation(), current = this.leads.goal();
    return !!choice && (choice.goal.revision !== current?.revision || choice.goal.candidate !== current.candidate ||
      !!choice.remote && choice.remote !== this.leads.remote() || !!current.proof?.stale);
  });
  protected confirm(goal: LeadGoal, remote: string | null): void {
    this.confirmation.set({ goal, remote });
  }
  protected async closeGoal(): Promise<void> {
    const choice = this.confirmation();
    if (!choice || this.leads.disabled() || this.changed()) return;
    const { goal, remote } = choice;
    if (await this.leads.command({ action: 'close', candidate: goal.candidate, remote, children: goal.workers.map(w => w.task) }, goal))
      this.confirmation.set(null);
  }
  /** Kept while its fold closes. Opening again starts a new form. */
  protected readonly form = linkedSignal<LeadExtra | null, { readonly kind: LeadExtra; readonly id: number } | null>({
    source: this.leads.extra,
    computation: (kind, before) => kind ? { kind, id: (before?.value?.id ?? 0) + 1 } : before?.value ?? null,
  });
  private readonly workerId = computed(() => this.leads.worker()?.task);
  protected readonly briefOpen = linkedSignal({ source: this.workerId, computation: () => false });
  protected readonly project = computed(() => { const card = this.leads.current(); return card ? this.leads.projectFor(card) : undefined; });
  protected readonly hue = computed(() => this.leads.goal() ? `var(--project-${this.project()?.hue ?? 'steel'})` : null);
  protected readonly tabs = computed<readonly SegmentOption[]>(() => {
    const goal = this.leads.goal(), plain = (id: LeadTab): SegmentOption => ({ id, label: id });
    return [...(goal?.question ? [{ ...plain('Question'), ...(goal.question.deferred ? {} : { status: 'attention' as const }) }] : []), plain('Result'),
      { ...plain('Conversation'), ...(this.leadLive()?.status === 'waiting' ? { status: 'attention' as const } : {}) }];
  });
  protected readonly leadLive = computed(() => this.leads.live().get(this.leads.goal()?.session ?? 0));
  protected readonly row = computed(() => this.leads.rows().find(row => row.worker.task === this.leads.worker()?.task));
  protected readonly note = linkedSignal({ source: this.workerId, computation: task => this.leads.draft('back-' + task) });
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  private readonly menu = viewChild<ElementRef<HTMLButtonElement>>('actions');
  protected restoreMenu(): void { this.menu()?.nativeElement.focus({ preventScroll: true }); }

  constructor() {
    this.leads.keys.pipe(takeUntilDestroyed()).subscribe(event => this.keyed(event));
  }

  private keyed(event: KeyboardEvent): void {
    const key = event.key.toLowerCase(), goal = this.leads.goal(), worker = this.leads.worker();
    if (!goal) return;
    if (this.leads.lead()) {
      const tab: LeadTab | undefined = key === 'q' && goal.question ? 'Question' : key === 'r' ? 'Result' : key === 'c' ? 'Conversation' : undefined;
      if (tab) { event.preventDefault(); this.show(tab); }
    } else if (worker && key === 'h' && !event.repeat) {
      if (worker.state === 'held') { event.preventDefault(); this.field()?.nativeElement.focus(); }
      else if (this.leads.canTake()) { event.preventDefault(); void this.leads.command({ action: 'take', child: worker.task }); }
    }
  }
  /** Until something is chosen here, what stands under the title waits for the name that travels there. */
  protected readonly opening = signal(true);
  protected show(tab: string): void {
    if (tab !== 'Question' && tab !== 'Result' && tab !== 'Conversation') return;
    this.opening.set(false);
    this.leads.showTab(tab);
  }
  protected write(text: string): void { this.note.set(text); this.leads.write('back-' + this.leads.worker()?.task, text); }
  protected async handback(child: number): Promise<void> {
    if (await this.leads.command({ action: 'handback', child, note: this.note().trim() })) {
      this.leads.write('back-' + child, '');
      if (this.workerId() === child) this.note.set('');
    }
  }
  protected handing(event: KeyboardEvent, child: number): void {
    if (event.isComposing || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (!this.leads.disabled()) void this.handback(child);
  }
}
