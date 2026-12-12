import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { _IdGenerator } from '@angular/cdk/a11y';
import { NgTemplateOutlet } from '@angular/common';
import { EaseSwapComponent, FoldComponent, IconComponent, ReachEndDirective, StatusGlyphComponent, TickerComponent, TooltipDirective, nearestScrollContainer } from '../ui';
import { TaskGroupComponent, TaskPeekDirective, type TaskPeekProvider, type TaskToolRequest } from '../tasks';
import type { TaskOutline, TaskSessionDisclosure, TaskSessionHistoryRequest } from '../tasks/task.models';
import { LeadMarkComponent } from './lead-mark.component';
import { LeadSignalComponent } from './lead-signal.component';
import { combineSignals, combinedLabel, entrySignal, leadSignal, type LeadSignal } from './lead-signal';
import { isEntryFinished, type LeadEntryView, type LeadRowView } from './lead.models';

export type LeadEntryRow =
  | { readonly kind: 'task'; readonly key: string; readonly entry: LeadEntryView; readonly task: TaskOutline }
  | { readonly kind: 'planned'; readonly key: string; readonly entry: LeadEntryView; readonly signal: LeadSignal; readonly glyph: LeadSignal; readonly label: string };

interface LeadEntryGroup {
  readonly rows: readonly LeadEntryRow[];
  readonly done: readonly LeadEntryRow[];
}

/**
 * The sidebar's LEADS section (§4.2). One 34px line per lead; while a lead is
 * open its caption folds in under the title, then all its open tasks in plan
 * order: started tasks are the standard `TaskGroup`, planned entries are light
 * rows, and finished ones fold into “N done”. Nothing reorders on a status
 * change and nothing hides behind “Show more”: the sidebar scrolls as one, the
 * heading sticks while the leads pass beneath it, and the next page of leads
 * loads as the end comes into view. Folded, the heading carries the combined
 * signal of every open lead.
 */
@Component({
  selector: 'ex-lead-outline',
  imports: [NgTemplateOutlet, EaseSwapComponent, FoldComponent, IconComponent, ReachEndDirective, StatusGlyphComponent, TickerComponent, TooltipDirective, TaskPeekDirective, TaskGroupComponent, LeadMarkComponent, LeadSignalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-outline.component.html',
  styleUrl: './lead-outline.component.css',
  host: { '(focusin)': 'remember($event)' },
})
export class LeadOutlineComponent {
  /** Open leads of the project, in start order. Finished leads (goal done) fold into “N done”. */
  readonly leads = input<readonly LeadRowView[]>([]);
  /** Started tasks by task ID: the same outlines `TaskList` renders. */
  readonly tasks = input<ReadonlyMap<string, TaskOutline>>(new Map());
  /** The owner can load leads beyond the supplied page; `moreLeadsRequested` asks as the end nears. */
  readonly hasMoreLeads = input(false);
  /** The next page of leads is being read. */
  readonly loadingMoreLeads = input(false);
  readonly selectedLead = input<string | null>(null);
  readonly selectedTask = input<string | null>(null);
  /** The selected session, forwarded to each `TaskGroup`. */
  readonly selectedSession = input<string | null>(null);
  readonly reveal = input<{ readonly sessionId: string } | null>(null);
  readonly showProjects = input(false);
  /** Explicit lead folds (true is open). They win over the selection default. */
  readonly folds = input<ReadonlyMap<string, boolean>>(new Map());
  /** Explicit task folds (true is collapsed); tasks without one fold unless they hold the selection. */
  readonly taskFolds = input<ReadonlyMap<string, boolean> | null>(null);
  /** Older all-or-nothing control: when set, it decides every task's fold. Prefer `taskFolds`. */
  readonly collapsedTasks = input<ReadonlySet<string> | null>(null);
  readonly sessionDisclosures = model<ReadonlyMap<string, TaskSessionDisclosure>>(new Map());
  readonly sectionCollapsed = input(false);
  readonly sessionCap = input(5);

  readonly peek = input<TaskPeekProvider | null>(null);
  readonly toolRequested = output<{ readonly request: TaskToolRequest; readonly leadId: number }>();
  readonly leadSelected = output<string>();
  readonly foldChange = output<{ readonly leadId: string; readonly open: boolean }>();
  readonly sectionCollapsedChange = output<boolean>();
  readonly selectSession = output<{ readonly taskId: string; readonly sessionId: string }>();
  readonly addSession = output<string>();
  readonly moreSessionsRequested = output<TaskSessionHistoryRequest>();
  readonly emptyTaskRequested = output<string>();
  readonly taskCollapseChange = output<{ readonly taskId: string; readonly collapsed: boolean }>();
  readonly plannedSelected = output<{ readonly leadId: string; readonly entryKey: string }>();
  readonly moreLeadsRequested = output<void>();
  readonly newLead = output<HTMLElement>();

  protected readonly headingId = inject(_IdGenerator).getId('ex-lead-outline-');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  protected readonly doneLeadsOpen = signal(false);
  private readonly doneEntriesOpen = signal<ReadonlySet<string>>(new Set());
  /** Local task folds when the owner doesn't control `collapsedTasks`. */
  private readonly localTaskFolds = signal<ReadonlyMap<string, boolean>>(new Map());
  private focusKey: string | null = null;
  private focusOrder: readonly string[] = [];

  protected readonly shownLeads = computed(() => this.leads().filter(lead => lead.goal !== 'done'));
  protected readonly finished = computed(() => this.leads().filter(lead => lead.goal === 'done'));
  /** What the folded section still tells you: every open lead's signal, combined. */
  protected readonly sectionSignal = computed(() => combineSignals(this.shownLeads().map(leadSignal)));
  protected readonly headingLabel = computed(() => {
    const words = this.sectionCollapsed() ? combinedLabel(this.sectionSignal()) : '';
    return [`Leads, ${this.leads().length}`, words].filter(Boolean).join(', ');
  });
  protected readonly groups = computed(() => new Map(this.leads().map(lead => [lead.id, this.group(lead)])));

  constructor() {
    // Focus never falls to <body>: when the focused lead row leaves, move to its neighbour or the heading.
    effect(() => {
      const keys = this.shownLeads().map(lead => `lead:${lead.id}`);
      untracked(() => {
        const previous = this.focusOrder, focused = this.focusKey;
        this.focusOrder = keys;
        if (!focused || keys.includes(focused) || !focused.startsWith('lead:')) return;
        const index = previous.indexOf(focused);
        const next = keys.find(key => previous.indexOf(key) > index) ?? keys.at(-1) ?? null;
        afterNextRender({ write: () => this.restoreFocus(next) }, { injector: this.injector });
      });
    });
  }

  protected isOpen(lead: LeadRowView): boolean {
    return this.folds().get(lead.id) ?? this.holdsSelection(lead);
  }

  protected rowLabel(lead: LeadRowView): string {
    const signal = leadSignal(lead);
    return [lead.title, this.showProjects() ? lead.project.name : '', lead.caption, signal.label !== lead.caption ? signal.label : '']
      .filter(Boolean).join(', ');
  }

  protected rowTooltip(lead: LeadRowView): string {
    return [lead.title, lead.caption].filter(Boolean).join(' · ');
  }

  protected leadSignal(lead: LeadRowView): LeadSignal {
    return leadSignal(lead);
  }

  protected toggle(lead: LeadRowView): void {
    this.foldChange.emit({ leadId: lead.id, open: !this.isOpen(lead) });
  }

  protected toggleSection(): void {
    const collapsing = !this.sectionCollapsed();
    // Folding from a stuck heading would leave it far above the view once its rows go;
    // bring the section's start to the top first so the heading stays where it was clicked.
    if (collapsing) this.alignStuckHeading();
    this.sectionCollapsedChange.emit(collapsing);
  }

  protected requestMoreLeads(): void {
    if (this.hasMoreLeads() && !this.loadingMoreLeads()) this.moreLeadsRequested.emit();
  }

  protected doneOpen(lead: LeadRowView): boolean {
    return this.doneEntriesOpen().has(lead.id);
  }

  protected toggleDone(lead: LeadRowView): void {
    this.doneEntriesOpen.update(open => {
      const next = new Set(open);
      if (!next.delete(lead.id)) next.add(lead.id);
      return next;
    });
  }

  /**
   * Lead task groups fold to their 34px row unless they hold the selection, so
   * an open lead stays within the sidebar's density budget (plan §4.2).
   */
  protected taskCollapsed(task: TaskOutline): boolean {
    const controlled = this.collapsedTasks();
    if (controlled) return controlled.has(task.id);
    const session = this.selectedSession();
    const holds = task.id === this.selectedTask() || (!!session && task.sessions.some(row => row.id === session));
    return this.taskFolds()?.get(task.id) ?? this.localTaskFolds().get(task.id) ?? !holds;
  }

  protected setTaskCollapsed(taskId: string, collapsed: boolean): void {
    if (!this.collapsedTasks() && !this.taskFolds()) this.localTaskFolds.update(folds => new Map(folds).set(taskId, collapsed));
    this.taskCollapseChange.emit({ taskId, collapsed });
  }

  protected setSessionDisclosure(taskId: string, disclosure: TaskSessionDisclosure | null): void {
    this.sessionDisclosures.update(previous => {
      const next = new Map(previous);
      if (disclosure) next.set(taskId, disclosure);
      else next.delete(taskId);
      return next;
    });
  }

  protected add(event: Event): void {
    if (event.currentTarget instanceof HTMLElement) this.newLead.emit(event.currentTarget);
  }

  protected remember(event: FocusEvent): void {
    const target = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-focus-key]') : null;
    this.focusKey = target?.dataset['focusKey'] ?? null;
  }

  private alignStuckHeading(): void {
    const section = this.host.querySelector('section'), heading = this.host.querySelector('h3');
    if (!section || !heading) return;
    const offset = section.getBoundingClientRect().top - heading.getBoundingClientRect().top;
    const scroller = nearestScrollContainer(section);
    // Direct arithmetic: the region's scroll-padding (which keeps focus clear of sticky rows) must not offset this.
    if (offset < -1 && scroller) scroller.scrollTop += section.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }

  private restoreFocus(key: string | null): void {
    const active = this.host.ownerDocument.activeElement;
    // Only recover focus we owned; never steal it from elsewhere.
    if (active && active !== this.host.ownerDocument.body && !this.host.contains(active)) return;
    const target = (key && this.host.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`))
      || this.host.querySelector<HTMLElement>('.heading');
    target?.focus();
  }

  private holdsSelection(lead: LeadRowView): boolean {
    if (lead.id === this.selectedLead()) return true;
    const task = this.selectedTask(), session = this.selectedSession();
    if (!task && !session) return false;
    return (lead.entries ?? []).some(entry => !!entry.taskId && this.entryHolds(entry, task, session));
  }

  private entryHolds(entry: LeadEntryView, task: string | null, session: string | null): boolean {
    if (!entry.taskId) return false;
    if (entry.taskId === task) return true;
    return !!session && !!this.tasks().get(entry.taskId)?.sessions.some(row => row.id === session);
  }

  private group(lead: LeadRowView): LeadEntryGroup {
    const entries = (lead.entries ?? []).filter(entry => entry.stage !== 'released');
    const titles = new Map(entries.map(entry => [entry.entryKey, entry.title]));
    const titleOf = (key: string) => titles.get(key);
    const toRow = (entry: LeadEntryView): LeadEntryRow => {
      const task = entry.taskId ? this.tasks().get(entry.taskId) : undefined;
      if (task) return { kind: 'task', key: `task:${entry.entryKey}`, entry, task };
      const signal = entrySignal(entry, lead.title, titleOf);
      return { kind: 'planned', key: `entry:${entry.entryKey}`, entry, signal, glyph: { kind: signal.kind, label: signal.label }, label: `${entry.title}, ${signal.label}` };
    };
    return {
      rows: entries.filter(entry => !isEntryFinished(entry)).map(toRow),
      done: entries.filter(isEntryFinished).map(toRow),
    };
  }
}
