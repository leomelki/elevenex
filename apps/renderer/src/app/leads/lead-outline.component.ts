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
import { EaseSwapComponent, FoldComponent, IconComponent, StatusGlyphComponent, TickerComponent, TooltipDirective } from '../ui';
import { TaskGroupComponent } from '../tasks/outline/task-group.component';
import type { TaskOutline, TaskSessionDisclosure, TaskSessionHistoryRequest } from '../tasks/task.models';
import { LeadMarkComponent } from './lead-mark.component';
import { LeadSignalComponent } from './lead-signal.component';
import { combineSignals, combinedLabel, count, entrySignal, leadSignal, type CombinedSignal, type LeadSignal } from './lead-signal';
import { isEntryFinished, type LeadEntryView, type LeadRowView } from './lead.models';

/** Leads shown before “N more leads”, and revealed per click. */
export const LEAD_CAP = 6;
/** Entries shown under an open lead before “N more”. */
export const LEAD_ENTRY_CAP = 5;

export type LeadEntryRow =
  | { readonly kind: 'task'; readonly key: string; readonly entry: LeadEntryView; readonly task: TaskOutline }
  | { readonly kind: 'planned'; readonly key: string; readonly entry: LeadEntryView; readonly signal: LeadSignal; readonly glyph: LeadSignal; readonly label: string };

interface LeadEntryGroup {
  readonly rows: readonly LeadEntryRow[];
  readonly hidden: number;
  readonly hiddenSignal: CombinedSignal;
  readonly done: readonly LeadEntryRow[];
}

/**
 * The sidebar's LEADS section (§4.2). One 34px line per lead; while a lead is
 * open its caption folds in under the title, then its tasks in plan order:
 * started tasks are the standard `TaskGroup`, planned entries are light rows.
 * Nothing reorders on a status change: caps reveal the selection in place, and
 * fold rows carry the combined signal of what they hide.
 */
@Component({
  selector: 'ex-lead-outline',
  imports: [NgTemplateOutlet, EaseSwapComponent, FoldComponent, IconComponent, StatusGlyphComponent, TickerComponent, TooltipDirective, TaskGroupComponent, LeadMarkComponent, LeadSignalComponent],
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
  /** The owner can load leads beyond the supplied page. */
  readonly hasMoreLeads = input(false);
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
  protected readonly leadCap = signal(LEAD_CAP);
  protected readonly doneLeadsOpen = signal(false);
  private readonly entryCaps = signal<ReadonlyMap<string, number>>(new Map());
  private readonly doneEntriesOpen = signal<ReadonlySet<string>>(new Set());
  /** Local task folds when the owner doesn't control `collapsedTasks`. */
  private readonly localTaskFolds = signal<ReadonlyMap<string, boolean>>(new Map());
  private focusKey: string | null = null;
  private focusOrder: readonly string[] = [];

  private readonly active = computed(() => this.leads().filter(lead => lead.goal !== 'done'));
  protected readonly finished = computed(() => this.leads().filter(lead => lead.goal === 'done'));
  protected readonly shownLeads = computed(() => {
    const cap = this.leadCap();
    return this.active().filter((lead, index) => index < cap || this.holdsSelection(lead));
  });
  private readonly hiddenLeads = computed(() => {
    const shown = new Set(this.shownLeads());
    return this.active().filter(lead => !shown.has(lead));
  });
  protected readonly moreLeads = computed(() => {
    const hidden = this.hiddenLeads();
    if (!hidden.length && !this.hasMoreLeads()) return null;
    const signal = combineSignals(hidden.map(leadSignal));
    return { count: hidden.length, signal, label: [hidden.length ? count(hidden.length, 'more lead', 'more leads') : 'More leads', combinedLabel(signal)].filter(Boolean).join(', ') };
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
    this.sectionCollapsedChange.emit(!this.sectionCollapsed());
  }

  protected showMoreLeads(): void {
    const firstHidden = this.hiddenLeads()[0];
    this.leadCap.update(cap => cap + LEAD_CAP);
    if (this.active().length <= this.leadCap() && this.hasMoreLeads()) this.moreLeadsRequested.emit();
    if (firstHidden) afterNextRender({ write: () => this.restoreFocus(`lead:${firstHidden.id}`) }, { injector: this.injector });
  }

  protected showMoreEntries(lead: LeadRowView): void {
    const group = this.groups().get(lead.id);
    const firstHidden = (lead.entries ?? []).filter(entry => entry.stage !== 'released' && !isEntryFinished(entry))
      .find(entry => !group?.rows.some(row => row.entry === entry));
    this.entryCaps.update(caps => new Map(caps).set(lead.id, (caps.get(lead.id) ?? LEAD_ENTRY_CAP) + LEAD_ENTRY_CAP));
    if (firstHidden) afterNextRender({ write: () => this.restoreFocus(`entry:${lead.id}:${firstHidden.entryKey}`) }, { injector: this.injector });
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

  protected combinedLabel(signal: CombinedSignal): string {
    return combinedLabel(signal);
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
    const open = entries.filter(entry => !isEntryFinished(entry));
    const cap = this.entryCaps().get(lead.id) ?? LEAD_ENTRY_CAP;
    const task = this.selectedTask(), session = this.selectedSession();
    const shown = open.filter((entry, index) => index < cap || this.entryHolds(entry, task, session));
    const hidden = open.filter(entry => !shown.includes(entry));
    return {
      rows: shown.map(toRow),
      hidden: hidden.length,
      hiddenSignal: combineSignals(hidden.map(entry => entrySignal(entry, lead.title, titleOf))),
      done: entries.filter(isEntryFinished).map(toRow),
    };
  }
}
