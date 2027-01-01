import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, computed, effect, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { SessionChatPreset, TaskArtefactAddress } from '@elevenex/shared';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, FoldComponent, IconButtonComponent, IconComponent, KbdComponent, SegmentedComponent, StatusGlyphComponent, TooltipDirective, type SegmentOption } from '../ui';
import { LeadAnswerComponent } from './lead-answer.component';
import { LeadBarComponent } from './lead-bar.component';
import { LeadFormComponent } from './lead-form.component';
import { LeadProgressComponent } from './lead-progress.component';
import { LeadQuestionComponent } from './lead-question.component';
import { LeadResultComponent } from './lead-result.component';
import { ArriveDirective, TravelToDirective } from './lead-travel';
import { ago, barMarks, type WorkerMark } from './lead-view';
import { LeadStore, type LeadExtra, type LeadTab } from './lead.store';

/** With less room than this, Progress folds into one line under the title. */
const ROOM = 860;

/**
 * The page of a goal and of its tasks, around the ordinary conversation. Its
 * Progress stays in place while the person moves between them.
 */
@Component({
  selector: 'ex-lead-place',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-place.component.html',
  styleUrls: ['./lead-scroll.css', './lead-place.component.css'],
  imports: [ArriveDirective, ButtonComponent, FoldComponent, IconButtonComponent, IconComponent, KbdComponent, SegmentedComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent,
    LeadAnswerComponent, LeadBarComponent, LeadFormComponent, LeadProgressComponent, LeadQuestionComponent, LeadResultComponent, TravelToDirective],
  host: { '[class.opening]': 'opening()', '[class.split]': 'split()', '[style.--hue]': 'hue()' },
})
export class LeadPlaceComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly workspace = this.leads.workspace;
  readonly presets = input<readonly SessionChatPreset[]>([]);
  readonly changes = output<void>();
  readonly browser = output<void>();
  readonly trial = output<TaskArtefactAddress>();
  readonly panelToggle = output<void>();
  readonly panelOpen = input(false);
  /** Progress is a region of its own beside the page. The shell then leaves the surfaces to them. */
  readonly splitChange = output<boolean>();
  private readonly room = signal(true);
  protected readonly split = computed(() => this.room() && !!this.leads.goal());
  protected readonly unfolded = linkedSignal({ source: () => this.leads.current()?.task, computation: () => false });
  protected readonly record = signal(false);
  protected readonly isDone = (mark: WorkerMark) => mark === 'done';
  /** Kept while its fold closes. Opening again starts a new form. */
  protected readonly form = linkedSignal<LeadExtra | null, { readonly kind: LeadExtra; readonly id: number } | null>({
    source: this.leads.extra,
    computation: (kind, before) => kind ? { kind, id: (before?.value?.id ?? 0) + 1 } : before?.value ?? null,
  });
  protected readonly briefOpen = linkedSignal({ source: () => this.leads.worker()?.task, computation: () => false });
  protected readonly bar = computed(() => barMarks(this.leads.rows()));
  protected readonly project = computed(() => { const card = this.leads.current(); return card ? this.leads.projectFor(card) : undefined; });
  protected readonly hue = computed(() => this.leads.goal() ? `var(--project-${this.project()?.hue ?? 'steel'})` : null);
  protected readonly tabs = computed<readonly SegmentOption[]>(() => {
    const goal = this.leads.goal(), plain = (id: LeadTab): SegmentOption => ({ id, label: id });
    return [...(goal?.question ? [{ ...plain('Question'), ...(goal.question.deferred ? {} : { status: 'attention' as const }) }] : []), plain('Result'),
      { ...plain('Conversation'), ...(this.leadLive()?.status === 'waiting' ? { status: 'attention' as const } : {}) }];
  });
  protected readonly leadLive = computed(() => this.leads.live().get(this.leads.goal()?.session ?? 0));
  protected readonly canAccept = computed(() => {
    const proof = this.leads.goal()?.proof;
    return !!proof && !proof.stale && !proof.accepted && proof.checks.length > 0 && proof.checks.every(check => check.verdict === 'passed');
  });
  protected readonly recent = computed(() => {
    const goal = this.leads.goal();
    return goal?.changes.map((text, index) => ({ text, when: goal.dated?.[index] ? ago(goal.dated[index]!) : '' })) ?? [];
  });
  protected readonly row = computed(() => this.leads.rows().find(row => row.worker.task === this.leads.worker()?.task));
  protected readonly note = linkedSignal({ source: () => this.leads.worker()?.task, computation: task => this.leads.draft('back-' + task) });
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');

  constructor() {
    const root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    let observer: ResizeObserver | undefined;
    afterNextRender(() => {
      observer = new ResizeObserver(entries => {
        const width = entries[0]?.contentRect.width ?? 0;
        if (width) this.room.set(width >= ROOM);
      });
      observer.observe(root);
    });
    inject(DestroyRef).onDestroy(() => observer?.disconnect());
    effect(() => this.splitChange.emit(this.split()));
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
  protected show(tab: string): void { this.opening.set(false); this.leads.preview.set(null); this.leads.tab.set(tab as LeadTab); this.unfolded.set(false); }
  protected write(text: string): void { this.note.set(text); this.leads.write('back-' + this.leads.worker()?.task, text); }
  protected async handback(child: number): Promise<void> {
    if (await this.leads.command({ action: 'handback', child, note: this.note().trim() })) this.leads.write('back-' + child, '');
  }
  protected handing(event: KeyboardEvent, child: number): void {
    if (event.isComposing || event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (!this.leads.disabled()) void this.handback(child);
  }
}
