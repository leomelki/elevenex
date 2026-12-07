import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ComposerComponent } from '../../src/app/conversation/composer/composer.component';
import type { AgentConfig, PermissionChoice } from '../../src/app/conversation/conversation.models';
import { SegmentedComponent, type SegmentOption } from '../../src/app/ui';
import {
  LeadHeaderComponent,
  LeadOutlineComponent,
  LeadPlanComponent,
  AUTONOMY_DETAILS,
  AUTONOMY_LABELS,
  LEAD_AUTONOMY_LEVELS,
  LeadTasksComponent,
  WorkStartComponent,
  workStartLabel,
  type LeadAutonomy,
  type LeadEntryView,
  type LeadHeaderAction,
  type LeadMessageState,
  type LeadRowView,
  type WorkMode,
} from '../../src/app/leads';
import { CHECKOUT_HEADER, CHECKOUT_TASKS, CLAUDE, LEADS, PAYMENTS, PROPOSED_PLAN } from './lead-components.fixture';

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
  imports: [ComposerComponent, SegmentedComponent, LeadHeaderComponent, LeadOutlineComponent, LeadPlanComponent, LeadTasksComponent, WorkStartComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-components-demo.component.html',
  styleUrl: './lead-components-demo.component.css',
})
export class LeadComponentsDemoComponent {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  protected readonly scenes = SCENES;
  protected readonly tasks = CHECKOUT_TASKS;
  protected readonly proposedPlan = PROPOSED_PLAN;
  protected readonly payments = PAYMENTS;
  protected readonly crew = CLAUDE;
  protected readonly examples = ['Make checkout retries safe and drop legacy coupons', 'Upgrade to Angular 22', 'Triage this week’s Sentry crashes'];
  protected readonly leadAgent: AgentConfig = { mark: 'CC', harness: 'Claude Code', model: 'Opus', thinking: 'High', context: 0.18 };
  protected readonly taskAgent: AgentConfig = { mark: 'CC', harness: 'Claude Code', model: 'Sonnet', thinking: 'Medium', context: 0.08 };

  /** In Lead mode the composer's permission picker sets the lead's autonomy, as the labelled picker does. */
  protected readonly autonomyChoices: readonly PermissionChoice[] = LEAD_AUTONOMY_LEVELS.map(id => ({ id, label: AUTONOMY_LABELS[id], detail: AUTONOMY_DETAILS[id] }));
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

  protected submitStart(text: string): void {
    if (text.toLowerCase().includes('fail')) {
      this.startError.set('the engine is offline');
      return;
    }
    this.startError.set(null);
    this.note(`${this.startLabel()}: ${text}${this.mode() === 'lead' ? ` (autonomy ${this.startAutonomy()})` : ''}`);
  }

  protected note(text: string): void {
    this.log.update(log => [text, ...log].slice(0, 4));
  }

  private later(run: () => void, delay: number): void {
    const timer = setTimeout(() => { this.timers.delete(timer); run(); }, delay);
    this.timers.add(timer);
  }
}
