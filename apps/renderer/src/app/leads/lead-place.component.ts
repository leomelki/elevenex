import { ChangeDetectionStrategy, Component, DOCUMENT, ElementRef, Injector, afterNextRender, computed, contentChild, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { SessionChatPreset, TaskArtefactAddress } from '@elevenex/shared';
import { CdkMenuTrigger } from '@angular/cdk/menu';
import { AgentMarkComponent } from '../conversation';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, DropdownItemComponent, DropdownMenuComponent, FoldComponent, IconButtonComponent, IconComponent, KbdComponent, TooltipDirective } from '../ui';
import { WorkspaceToolAccess } from '../workspace/workspace-tool-access';
import { working, type Step } from './goal-view';
import { keepFocus } from './kept-focus';
import { LeadCloseComponent } from './lead-close.component';
import { LeadDockComponent } from './lead-dock.component';
import { LeadFormComponent } from './lead-form.component';
import { LeadResultComponent } from './lead-result.component';
import { LeadStripComponent } from './lead-strip.component';
import { WorkerGlyphComponent } from './worker-glyph.component';
import { ArriveDirective, TravelToDirective } from './lead-travel';
import { repoOf, repositories } from './lead-view';
import { LeadStore, type LeadExtra, type LeadTab } from './lead.store';

/**
 * The page of a goal is its conversation. How far it is stands above it in one line, and what
 * waits for the person stands right over the composer. Its tasks share the regular chat as well.
 */
@Component({
  selector: 'ex-lead-place',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-place.component.html',
  styleUrls: ['./lead-scroll.css', './lead-place.component.css'],
  imports: [AgentMarkComponent, ArriveDirective, ButtonComponent, CdkMenuTrigger, DropdownItemComponent, DropdownMenuComponent, FoldComponent, IconButtonComponent, IconComponent, KbdComponent,
    LeadCloseComponent, LeadFormComponent, LeadResultComponent, LeadStripComponent, ProjectMarkComponent, TooltipDirective, TravelToDirective, WorkerGlyphComponent],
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
  /** What had the focus is done, and the conversation is what goes on. */
  readonly conversationFocused = output<void>();
  readonly panelOpen = input(false);
  protected readonly view = this.leads.view;
  protected readonly busy = computed(() => working(this.view().phase));
  private readonly access = inject(WorkspaceToolAccess, { optional: true });
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly strip = viewChild(LeadStripComponent);
  /** Inside the conversation, over its composer. The owner puts both in here. */
  private readonly dock = contentChild(LeadDockComponent, { descendants: true });
  protected readonly closing = viewChild.required(LeadCloseComponent);

  /** What the person decided about the goal as a whole, from the conversation or from the full result. */
  async act(step: Step): Promise<void> {
    const goal = this.leads.goal();
    if (!goal) return;
    switch (step) {
      case 'push': case 'close': case 'finish': this.closing().ask(goal, this.leads.canPush()); return;
      case 'accept': await this.leads.command({ action: 'accept', candidate: goal.candidate }, goal); break;
      case 'resume': await this.leads.command({ action: 'pause', paused: false }, goal); break;
      case 'recheck': await this.leads.tell(goal, 'Verify the current candidate again.'); break;
      case 'fix': await this.leads.tell(goal, 'Address the failed or untested checks, then verify the result.'); break;
    }
  }
  /** The workspace opens the changes of the goal itself. Another repository has a task of its own for its branch. */
  protected seeChanges(task: number): void {
    if (task === this.leads.goal()?.task) this.changes.emit();
    else this.access?.visit({ taskId: task, tool: 'changes' }, { comparison: 'branch' });
  }
  /** What took the place of a control that did its work, so that the keyboard goes on from there. */
  private moveOn(): void {
    if (this.leads.composerOnly()) this.strip()?.focus();
    else if (!this.dock()?.focus()) this.conversationFocused.emit();
  }
  /** Kept while its fold closes. Opening again starts a new form. */
  protected readonly form = linkedSignal<LeadExtra | null, { readonly kind: LeadExtra; readonly id: number } | null>({
    source: this.leads.extra,
    computation: (kind, before) => kind ? { kind, id: (before?.value?.id ?? 0) + 1 } : before?.value ?? null,
  });
  private readonly workerId = computed(() => this.leads.worker()?.task);
  protected readonly briefOpen = linkedSignal({ source: this.workerId, computation: () => false });
  protected readonly project = computed(() => { const card = this.leads.current() ?? this.leads.begins(); return card ? this.leads.projectFor(card) : undefined; });
  protected readonly hue = computed(() => this.leads.goal() || this.leads.begins() ? `var(--project-${this.project()?.hue ?? 'steel'})` : null);
  /** Where the work of this task goes. */
  protected readonly joins = computed(() => { const goal = this.leads.goal(), worker = this.leads.worker(); return goal && worker ? repoOf(worker, goal)?.branch ?? goal.branch : ''; });
  protected readonly many = computed(() => repositories(this.leads.goal()).length > 0);
  protected readonly row = computed(() => this.leads.rows().find(row => row.worker.task === this.leads.worker()?.task));
  protected readonly note = linkedSignal({ source: this.workerId, computation: task => this.leads.draft('back-' + task) });
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  private readonly menu = viewChild<ElementRef<HTMLButtonElement>>('actions');
  protected restoreMenu(): void { this.menu()?.nativeElement.focus({ preventScroll: true }); }

  constructor() {
    keepFocus({ within: 'ex-lead-dock, ex-lead-strip, .reading, .path, .assignment, .yours', pending: () => this.leads.busy(), moved: () => this.moveOn() });
    this.leads.keys.pipe(takeUntilDestroyed()).subscribe(event => this.keyed(event));
  }

  private keyed(event: KeyboardEvent): void {
    const key = event.key.toLowerCase(), goal = this.leads.goal(), worker = this.leads.worker();
    if (!goal) return;
    if (this.leads.lead()) {
      if (event.repeat) return;
      if (key === 'q' && goal.question) { event.preventDefault(); this.show('Question'); this.dock()?.focusQuestion(); }
      else if (key === 'r' && this.leads.planned()) { event.preventDefault(); this.show(this.leads.composerOnly() ? 'Conversation' : 'Result'); this.strip()?.focus(); }
      else if (key === 'c') { event.preventDefault(); this.show('Conversation'); }
    } else if (worker && key === 'h' && !event.repeat) {
      if (worker.state === 'held') { event.preventDefault(); this.field()?.nativeElement.focus(); }
      else if (this.leads.canTake()) { event.preventDefault(); void this.leads.command({ action: 'take', child: worker.task }); }
    }
  }
  /** Until something is chosen here, what stands under the title waits for the name that travels there. */
  protected readonly opening = signal(true);
  show(tab: LeadTab): void {
    this.opening.set(false);
    this.leads.showTab(tab);
    // Somebody with a plain key had the focus nowhere.
    afterNextRender(() => { const now = this.document.activeElement; if (!now || now === this.document.body) this.moveOn(); }, { injector: this.injector });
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
