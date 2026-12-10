import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ComposerComponent } from '../../src/app/conversation/composer/composer.component';
import type { AgentConfig, AgentHarness } from '../../src/app/conversation';
import { branchFromTitle, type BranchInfo } from '../../src/app/tasks';
import { DropdownComponent, SegmentedComponent, type DropdownOption, type SegmentOption } from '../../src/app/ui';
import {
  LeadHeaderComponent,
  LeadOutlineComponent,
  LeadPlanComponent,
  AUTONOMY_DETAILS,
  AUTONOMY_LABELS,
  LEAD_AUTONOMY_LEVELS,
  LeadTasksComponent,
  WorkStartBranchMenuComponent,
  WorkStartComponent,
  workStartLabel,
  type LeadAutonomy,
  type LeadEntryView,
  type LeadHeaderAction,
  type LeadMessageState,
  type LeadRowView,
  type WorkMode,
} from '../../src/app/leads';
import { CHECKOUT_HEADER, CHECKOUT_TASKS, LEADS, PROPOSED_PLAN, START_BRANCHES, START_PROJECTS } from './lead-components.fixture';

type Scene = 'lead' | 'start';

const SCENES: readonly SegmentOption[] = [
  { id: 'lead', label: 'Lead view' },
  { id: 'start', label: 'WorkStart' },
];

/**
 * Focused preview of the production lead components with synthetic data:
 * the 40-lead outline, the lead header and plan, the Tasks side view and
 * WorkStart. Owner behavior (take over, messages, folds) is simulated here;
 * nothing talks to a platform.
 */
@Component({
  selector: 'ex-lead-components-demo',
  imports: [ComposerComponent, DropdownComponent, SegmentedComponent, WorkStartBranchMenuComponent, LeadHeaderComponent, LeadOutlineComponent, LeadPlanComponent, LeadTasksComponent, WorkStartComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-components-demo.component.html',
  styleUrl: './lead-components-demo.component.css',
})
export class LeadComponentsDemoComponent {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  protected readonly scenes = SCENES;
  protected readonly tasks = CHECKOUT_TASKS;
  protected readonly proposedPlan = PROPOSED_PLAN;
  protected readonly examples = ['Make checkout retries safe and drop legacy coupons', 'Upgrade to Angular 22', 'Triage this week’s Sentry crashes'];
  protected readonly autonomyOptions: readonly DropdownOption[] = LEAD_AUTONOMY_LEVELS.map(id => ({ id, label: AUTONOMY_LABELS[id], detail: AUTONOMY_DETAILS[id] }));
  protected readonly projectOptions: readonly DropdownOption[] = START_PROJECTS.map(project => ({ id: project.id, label: project.name }));
  protected readonly repoOptions: readonly DropdownOption[] = [{ id: 'api', label: 'payments-api' }, { id: 'web', label: 'checkout-web' }];
  protected readonly harnesses: readonly AgentHarness[] = [
    { id: 'claude', label: 'Claude Code', mark: 'claude', models: [
      { id: 'sonnet', label: 'Sonnet', thinking: ['medium', 'high'] },
      { id: 'opus', label: 'Opus', thinking: ['high', 'max'], supportsFastMode: true },
    ] },
    { id: 'codex', label: 'Codex', mark: 'codex', models: [
      { id: 'gpt-6', label: 'GPT-6', thinking: ['medium', 'high'], supportsFastMode: true },
      { id: 'gpt-6-mini', label: 'GPT-6 Mini', thinking: ['medium', 'high'] },
    ] },
  ];
  protected readonly scene = signal<Scene>('lead');
  protected readonly leads = signal<readonly LeadRowView[]>(LEADS);
  protected readonly entries = signal<readonly LeadEntryView[]>(LEADS[0]!.entries ?? []);
  protected readonly selectedLead = signal<string | null>('checkout');
  protected readonly selectedTask = signal<string | null>(null);
  protected readonly selectedSession = signal<string | null>(null);
  protected readonly folds = signal<ReadonlyMap<string, boolean>>(new Map());
  protected readonly sectionCollapsed = signal(false);
  protected readonly panelOpen = signal(true);
  protected readonly messageStates = signal<ReadonlyMap<string, LeadMessageState>>(new Map());
  protected readonly autonomy = signal<LeadAutonomy>('auto');
  protected readonly planStarting = signal(false);
  protected readonly planStarted = signal(false);
  protected readonly mode = signal<WorkMode>('task');
  protected readonly startAutonomy = signal<LeadAutonomy>('auto');
  protected readonly draft = signal('');
  protected readonly startError = signal<string | null>(null);
  protected readonly startBusy = signal(false);
  protected readonly projectId = signal(START_PROJECTS[0]!.id);
  protected readonly project = computed(() => START_PROJECTS.find(project => project.id === this.projectId()) ?? null);
  protected readonly repoId = signal('api');
  protected readonly agent = signal<AgentConfig>({ harness: 'claude', mark: 'claude', model: 'sonnet', thinking: 'medium' });
  protected readonly leadAgent = signal<AgentConfig>({ harness: 'codex', mark: 'codex', model: 'gpt-6', thinking: 'medium' });
  protected readonly existingBranch = signal<string | null>(null);
  protected readonly newBranch = computed(() => branchFromTitle(this.draft().trim().split('\n', 1)[0] ?? ''));
  protected readonly branchQuery = signal('');
  protected readonly branchResults = signal<readonly BranchInfo[]>([]);
  protected readonly branchLoading = signal(false);
  protected readonly branchError = signal<string | null>(null);
  private branchSearch: ReturnType<typeof setTimeout> | undefined;
  protected readonly log = signal<readonly string[]>([]);
  private messagesSent = 0;

  protected readonly shownLeads = computed(() => this.leads().map(lead => lead.id === 'checkout' ? { ...lead, entries: this.entries() } : lead));
  protected readonly header = computed(() => ({ ...CHECKOUT_HEADER, entries: this.entries(), autonomy: this.autonomy() }));
  protected readonly startLabel = computed(() => workStartLabel(this.mode()));
  protected readonly suggestLead = computed(() => this.draft().split(/\band\b|[;,\n]/).filter(part => part.trim().length > 8).length >= 3);
  protected readonly recordPlan = computed(() => this.planStarted()
    ? this.proposedPlan.map((entry, index) => index < 2 ? { ...entry, stage: 'working' as const, taskId: entry.entryKey === 'tokens' ? 'e2e' : 'build' } : entry)
    : this.proposedPlan);

  constructor() {
    inject(DestroyRef).onDestroy(() => this.timers.forEach(clearTimeout));
  }

  protected selectLead(id: string): void {
    this.selectedLead.set(id);
    this.selectedTask.set(null);
    this.selectedSession.set(null);
    this.note(`Open lead ${id}`);
  }

  protected selectSession(event: { readonly taskId: string; readonly sessionId: string }): void {
    this.selectedLead.set(null);
    this.selectedTask.set(event.taskId);
    this.selectedSession.set(event.sessionId);
    this.note(`Open session ${event.sessionId}`);
  }

  protected fold(event: { readonly leadId: string; readonly open: boolean }): void {
    this.folds.update(folds => new Map(folds).set(event.leadId, event.open));
  }

  protected takeOver(taskId: string): void {
    this.entries.update(entries => entries.map(entry => entry.taskId === taskId ? { ...entry, stage: 'released' as const } : entry));
    this.note(`Took over ${taskId}: it moves to your Tasks`);
  }

  /** Every second message fails, to exercise the retained draft and Retry. */
  protected message(event: { readonly taskId: string; readonly text: string }): void {
    const fail = ++this.messagesSent % 2 === 0;
    this.messageStates.update(states => new Map(states).set(event.taskId, 'sending'));
    this.later(() => this.messageStates.update(states => {
      const next = new Map(states);
      if (fail) next.set(event.taskId, { error: 'the lead is busy; try again' });
      else next.delete(event.taskId);
      return next;
    }), 900);
    this.note(`Message to ${event.taskId}: ${event.text}`);
  }

  protected headerAction(action: LeadHeaderAction): void {
    if (action.kind === 'autonomy') this.autonomy.set(action.autonomy);
    this.note(`Lead action: ${action.kind}`);
  }

  protected startPlan(): void {
    this.planStarting.set(true);
    this.later(() => { this.planStarting.set(false); this.planStarted.set(true); }, 900);
  }

  protected setStartAutonomy(id: string): void {
    const level = LEAD_AUTONOMY_LEVELS.find(candidate => candidate === id);
    if (level) this.startAutonomy.set(level);
  }

  protected chooseProject(id: string): void {
    this.projectId.set(id);
    this.existingBranch.set(null);
  }

  /** Simulated bounded search: “slow” stays loading, “fail” reports an error, a newer query wins. */
  protected searchBranches(query: string): void {
    this.cancelBranchSearch();
    this.branchQuery.set(query);
    this.branchError.set(null);
    this.branchLoading.set(true);
    if (query.includes('slow')) return;
    const search = setTimeout(() => {
      this.timers.delete(search);
      this.branchLoading.set(false);
      if (query.includes('fail')) { this.branchError.set('Branches could not be loaded.'); return; }
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      this.branchResults.set(START_BRANCHES.filter(branch => words.every(word => branch.name.includes(word))));
    }, 350);
    this.timers.add(search);
    this.branchSearch = search;
  }

  protected cancelBranchSearch(): void {
    if (this.branchSearch) { clearTimeout(this.branchSearch); this.timers.delete(this.branchSearch); }
    this.branchSearch = undefined;
    this.branchLoading.set(false);
  }

  /** “fail” in the draft shows the start error with Retry; every start is busy for a moment first. */
  protected submitStart(text: string): void {
    if (this.startBusy() || !text.trim()) return;
    this.startBusy.set(true);
    this.startError.set(null);
    this.later(() => {
      this.startBusy.set(false);
      if (text.toLowerCase().includes('fail')) { this.startError.set('the engine is offline'); return; }
      const branch = this.existingBranch() ?? `${this.newBranch() || 'new branch'} from main`;
      this.note(`${this.startLabel()}: ${text}${this.mode() === 'lead' ? ` (autonomy ${this.startAutonomy()})` : ` on ${branch}`}`);
    }, 800);
  }

  protected note(text: string): void {
    this.log.update(log => [text, ...log].slice(0, 4));
  }

  private later(run: () => void, delay: number): void {
    const timer = setTimeout(() => { this.timers.delete(timer); run(); }, delay);
    this.timers.add(timer);
  }
}
