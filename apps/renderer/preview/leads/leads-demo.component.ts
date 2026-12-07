import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, inject, signal } from '@angular/core';
import { AppShellComponent } from '../../src/app/shell/app-shell.component';
import { ProjectRailComponent } from '../../src/app/tasks/projects/project-rail.component';
import { StatusSummaryComponent } from '../../src/app/tasks/projects/status-summary.component';
import { TaskListComponent } from '../../src/app/tasks/outline/task-list.component';
import { deriveTaskAttention } from '../../src/app/tasks/outline/task-attention';
import { PanelTabsComponent } from '../../src/app/tasks/navigation/panel-tabs.component';
import { TitleIslandComponent } from '../../src/app/machines/title-island.component';
import { IslandNameComponent } from '../../src/app/machines/island-name.component';
import { ComposerComponent } from '../../src/app/conversation/composer/composer.component';
import { MessageComponent } from '../../src/app/conversation/chat/message.component';
import { TurnComponent } from '../../src/app/conversation/turns/turn.component';
import { MarkdownComponent } from '../../src/app/conversation/markdown/markdown.component';
import {
  ButtonComponent, IconButtonComponent, IconComponent, StatusGlyphComponent, ToastStackComponent, TooltipDirective, type ToastNotice,
} from '../../src/app/ui';
import type { PanelTab, StatusCounts, SummaryStatus, TaskOutline } from '../../src/app/tasks/task.models';
import type { AgentConfig, PermissionChoice } from '../../src/app/conversation/conversation.models';
import type { Machine } from '../../src/app/machines/machine.models';
import {
  AUTONOMY_DETAILS, AUTONOMY_LABELS, DecisionCardComponent, DecisionQueueComponent, LeadActivityComponent, LeadHeaderComponent, LeadOutlineComponent,
  LeadPlanComponent, LeadTasksComponent, LeadWakeComponent, NeedsYouListComponent, WorkStartComponent, mergeNeedsYou, settleDraft, workStartLabel,
  type Decision, type DecisionAnswerIntent, type DecisionLifecycle, type LeadActivityUpdate, type LeadAutonomy, type LeadHeaderView, type LeadRowView,
  type NeedsYouItem, type SourceTarget, type StuckLead, type WorkMode,
} from '../../src/app/leads';
import {
  ACTIVITY, ATTENTION_SINCE, CHECKOUT_ENTRIES, CHECKOUT_HEADER, CLAUDE, COUPON_STEPS, COUPONS_ASK, DECISIONS, LEADS, MANUAL_TASKS,
  LEAD_TASKS, MORE_ACTIVITY, NOW, PLAN_STEPS, PROJECTS, STUCK,
} from './leads.fixture';

type Scene = 'lead' | 'queue' | 'start' | 'session';

/** How long the study's fake engine takes to save an answer, and then for the lead to act on it. */
const SAVE_MS = 700;
const ACT_MS = 2400;

/**
 * The `/leads` composition study: the production lead components in the real
 * shell, fed by a 40-lead, three-project fixture. A small preview-local
 * engine drives the decision lifecycle (saving, sent, acted, a failed save, a
 * conflict, a withdrawal) so every state can be exercised and captured.
 */
@Component({
  selector: 'ex-leads-demo',
  imports: [
    AppShellComponent, ProjectRailComponent, StatusSummaryComponent, TaskListComponent, PanelTabsComponent, TitleIslandComponent, IslandNameComponent,
    ComposerComponent, MessageComponent, TurnComponent, MarkdownComponent, ButtonComponent, IconButtonComponent, IconComponent,
    StatusGlyphComponent, ToastStackComponent, TooltipDirective, DecisionCardComponent, DecisionQueueComponent, LeadActivityComponent, LeadHeaderComponent,
    LeadOutlineComponent, LeadPlanComponent, LeadTasksComponent, LeadWakeComponent, NeedsYouListComponent, WorkStartComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './leads-demo.component.html',
  styleUrl: './leads-demo.component.css',
  host: { '(document:keydown)': 'shortcut($event)' },
})
export class LeadsDemoComponent {
  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  readonly machine: Machine = { id: 'local', name: 'This Mac', kind: 'local', conn: 'live', color: 'pine' };
  readonly now = NOW;
  readonly leads = LEADS;
  readonly checkoutEntries = CHECKOUT_ENTRIES;
  readonly leadTasks = LEAD_TASKS;
  readonly planSteps = PLAN_STEPS;
  readonly couponSteps = COUPON_STEPS;
  readonly couponsAsk = COUPONS_ASK;
  readonly crew = CLAUDE;
  readonly examples = ['Make checkout retries safe and drop legacy coupons', 'Upgrade to Angular 22', 'Triage this week’s Sentry crashes'];
  readonly leadAgent: AgentConfig = { mark: 'CC', harness: 'Claude Code', model: 'Opus', thinking: 'High', context: 0.18 };
  readonly taskAgent: AgentConfig = { mark: 'CC', harness: 'Claude Code', model: 'Sonnet', thinking: 'Medium', context: 0.08 };
  readonly autonomyChoices: readonly PermissionChoice[] = (['ask', 'auto', 'full'] as const).map(id => ({ id, label: AUTONOMY_LABELS[id], detail: AUTONOMY_DETAILS[id] }));
  readonly leadTabs: readonly PanelTab[] = [
    { id: 'tasks', label: 'Tasks', icon: 'lead' },
    { id: 'terminal', label: 'Terminal', icon: 'terminal' },
    { id: 'browser', label: 'Browser', icon: 'globe' },
  ];
  readonly workStartLabel = workStartLabel;

  readonly scene = signal<Scene>('lead');
  readonly selectedLead = signal('checkout');
  readonly selectedSession = signal<{ readonly taskId: string; readonly sessionId: string } | null>(null);
  readonly queueKey = signal<string | null>(null);
  readonly panelOpen = signal(true);
  readonly panel = signal('tasks');
  readonly filter = signal<SummaryStatus | null>(null);
  readonly folds = signal<ReadonlyMap<string, boolean>>(new Map());
  /** A lead's tasks start folded to one row each, as the density budget assumes (§4.2). */
  readonly collapsedTasks = signal<ReadonlySet<string>>(new Set(LEAD_TASKS.keys()));
  readonly autonomy = signal<ReadonlyMap<string, LeadAutonomy>>(new Map());
  readonly startMode = signal<WorkMode>('lead');
  readonly startAutonomy = signal<LeadAutonomy>('auto');
  readonly draft = signal('');
  readonly toasts = signal<readonly ToastNotice[]>([]);
  readonly theme = signal<'light' | 'dark'>(this.document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light');

  /** The preview engine's state. */
  readonly lifecycles = signal<ReadonlyMap<string, DecisionLifecycle>>(new Map());
  /** Decisions no longer waiting on you (answered, conflicted, withdrawn). */
  readonly settledDecisions = signal<ReadonlySet<string>>(new Set());
  readonly stuck = signal<readonly StuckLead[]>(STUCK);
  readonly activity = signal<readonly LeadActivityUpdate[]>(ACTIVITY);
  readonly activityIsNew = signal(false);
  readonly failNextSave = signal(false);

  readonly decisions = computed(() => DECISIONS.filter(decision => !this.settledDecisions().has(decision.id)));
  readonly needs = computed<readonly NeedsYouItem[]>(() => mergeNeedsYou({
    attention: deriveTaskAttention(this.manualTasks(), { showProjects: true }),
    attentionSince: ATTENTION_SINCE,
    decisions: this.decisions(),
    stuck: this.stuck(),
  }, NOW));
  readonly manualTasks = signal<readonly TaskOutline[]>(MANUAL_TASKS);
  readonly lead = computed(() => LEADS.find(lead => lead.id === this.selectedLead()) ?? LEADS[0]!);
  readonly leadHeader = computed<LeadHeaderView>(() => {
    const lead = this.lead();
    const autonomy = this.autonomy().get(lead.id) ?? 'auto';
    if (lead.id === 'checkout') return { ...CHECKOUT_HEADER, autonomy };
    return {
      id: lead.id, title: lead.title, project: lead.project, thinking: lead.thinking, autonomy,
      checkout: { repo: lead.project.name.toLowerCase().replace(/\W+/g, '-'), ref: 'main', commit: '9c1e2ab', freshness: 'refreshed 4 min ago' },
      entries: lead.entries ?? [], paused: lead.goal === 'paused', taskLimit: 6, rulesCount: 0,
    };
  });
  readonly selectedNeedKey = computed(() => {
    if (this.scene() === 'queue') return this.queueKey() ?? this.needs()[0]?.key ?? null;
    const session = this.selectedSession();
    return this.scene() === 'session' && session ? `attention:${session.taskId}:${session.sessionId}` : null;
  });
  readonly queueItem = computed(() => {
    const key = this.queueKey();
    return key ? this.needs().find(item => item.key === key) ?? null : this.needs()[0] ?? null;
  });
  /** The queue's full decision: retained while its settled card is still on screen. */
  readonly queueDecision = computed<Decision | null>(() => {
    const key = this.queueKey() ?? this.needs()[0]?.key;
    return key?.startsWith('decision:') ? DECISIONS.find(decision => `decision:${decision.id}` === key) ?? null : null;
  });
  readonly queueLifecycle = computed(() => {
    const decision = this.queueDecision();
    return decision ? this.lifecycles().get(decision.id) ?? null : null;
  });
  readonly couponDecision = DECISIONS[0]!;
  readonly couponLifecycle = computed(() => this.lifecycles().get(this.couponDecision.id) ?? null);
  readonly counts = computed<StatusCounts>(() => ({
    attention: this.needs().length,
    running: LEADS.reduce((sum, lead) => sum + lead.working, 0) + 2,
    review: LEADS.filter(lead => lead.unread).length + 1,
    done: 4,
  }));
  readonly runningSummary = computed(() => `${LEADS.filter(lead => lead.goal !== 'done').length} leads, ${this.counts().running} agents working`);
  readonly railProjects = computed(() => PROJECTS.map(project => ({
    ...project,
    attention: this.needs().filter(item => this.projectOf(item) === project.name).length || undefined,
  })));
  readonly sessionTask = computed<TaskOutline | null>(() => {
    const session = this.selectedSession();
    if (!session) return null;
    return MANUAL_TASKS.find(task => task.id === session.taskId) ?? LEAD_TASKS.get(session.taskId) ?? null;
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => { for (const timer of this.timers) clearTimeout(timer); });
  }

  /** ⌘N and ⌘L open New in either mode; ⌘I opens Needs you. */
  shortcut(event: KeyboardEvent): void {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === 'n' || key === 'l') { event.preventDefault(); this.newWork(key === 'n' ? 'task' : 'lead'); }
    else if (key === 'i') { event.preventDefault(); this.openQueue(null); }
  }

  newWork(mode: WorkMode): void {
    this.startMode.set(mode);
    this.scene.set('start');
    this.panelOpen.set(false);
  }

  selectLead(id: string): void {
    this.selectedLead.set(id);
    this.selectedSession.set(null);
    this.scene.set('lead');
    this.panel.set('tasks');
    this.panelOpen.set(this.roomForPanel());
  }

  openSession(target: SourceTarget): void {
    this.selectedSession.set(target);
    this.scene.set('session');
    this.panelOpen.set(false);
  }

  openQueue(key: string | null): void {
    this.queueKey.set(key);
    this.scene.set('queue');
    this.panelOpen.set(false);
  }

  openNeed(item: NeedsYouItem): void {
    if (item.kind === 'session') this.openSession({ taskId: item.taskId, sessionId: item.session.id });
    else this.openQueue(item.key);
  }

  /** The Needs you list emptied under focus: hand focus to the LEADS section. */
  focusLeads(): void {
    this.host.querySelector<HTMLElement>('ex-lead-outline button, ex-task-list button')?.focus();
  }

  setFold(event: { readonly leadId: string; readonly open: boolean }): void {
    this.folds.update(folds => new Map(folds).set(event.leadId, event.open));
  }

  setTaskCollapsed(event: { readonly taskId: string; readonly collapsed: boolean }): void {
    this.collapsedTasks.update(set => {
      const next = new Set(set);
      if (event.collapsed) next.add(event.taskId); else next.delete(event.taskId);
      return next;
    });
  }

  setAutonomy(value: string): void {
    if (value !== 'ask' && value !== 'auto' && value !== 'full') return;
    this.autonomy.update(map => new Map(map).set(this.selectedLead(), value));
  }

  /** Preview engine: save, then hand to the lead, then the lead acts. */
  answer(intent: DecisionAnswerIntent): void {
    const decision = DECISIONS.find(item => item.id === intent.decisionId);
    if (!decision) return;
    const current = this.lifecycles().get(decision.id)?.phase;
    if (current && current !== 'draft' && current !== 'error') return;
    const answer = settleDraft(decision, intent.draft);
    this.setLifecycle(decision.id, { phase: 'saving', answer });
    this.later(() => {
      if (this.failNextSave()) {
        this.failNextSave.set(false);
        this.setLifecycle(decision.id, { phase: 'error', error: 'The engine didn’t confirm it in time.' });
        return;
      }
      this.setLifecycle(decision.id, { phase: 'sent', answer });
      this.settle(decision.id);
      this.later(() => {
        if (this.lifecycles().get(decision.id)?.phase === 'sent') this.setLifecycle(decision.id, { phase: 'acted', answer, actedAt: NOW });
      }, ACT_MS);
    }, SAVE_MS);
  }

  /** Another window answers the decision on screen first. */
  answerElsewhere(): void {
    const decision = this.focusedDecision();
    if (!decision) return;
    const other = decision.options.find(option => option.suggested) ?? decision.options[0];
    this.setLifecycle(decision.id, { phase: 'conflict', conflict: { label: other?.label ?? 'Approve', delegated: false, remember: false, by: 'user' } });
    this.settle(decision.id);
  }

  /** The source stops waiting (you took the task over) while the decision is on screen. */
  withdraw(): void {
    const decision = this.focusedDecision();
    if (!decision) return;
    this.setLifecycle(decision.id, { phase: 'withdrawn', withdrawnReason: `you took ${decision.source?.title ?? 'its task'} over` });
    this.settle(decision.id);
    this.toast(`You took ${decision.source?.title ?? 'the task'} over · its questions now come to you`);
  }

  retryLead(leadId: string): void {
    this.stuck.update(items => items.filter(item => item.lead.id !== leadId));
    this.toast(`${LEADS.find(lead => lead.id === leadId)?.title ?? 'The lead'} picked up its 3 waiting updates`);
  }

  /** Everything answered elsewhere: Needs you empties and the queue says so. */
  clearNeeds(): void {
    this.settledDecisions.set(new Set(DECISIONS.map(decision => decision.id)));
    this.stuck.set([]);
    this.manualTasks.update(tasks => tasks.map(task => ({
      ...task, sessions: task.sessions.map(session => session.status === 'attention' ? { ...session, status: 'running' as const } : session),
    })));
  }

  /** One more silent update: the Activity line counts it without moving. */
  silentUpdate(): void {
    const next = MORE_ACTIVITY[(this.activity().length - ACTIVITY.length) % MORE_ACTIVITY.length]!;
    this.activityIsNew.set(true);
    this.activity.update(updates => [...updates, { ...next, id: `${next.id}-${updates.length}` }]);
  }

  reset(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.lifecycles.set(new Map());
    this.settledDecisions.set(new Set());
    this.stuck.set(STUCK);
    this.manualTasks.set(MANUAL_TASKS);
    this.activity.set(ACTIVITY);
    this.activityIsNew.set(false);
    this.failNextSave.set(false);
    this.queueKey.set(null);
    this.collapsedTasks.set(new Set(LEAD_TASKS.keys()));
    this.folds.set(new Map());
    this.toasts.set([]);
    this.selectLead('checkout');
  }

  toggleTheme(): void {
    const theme = this.theme() === 'dark' ? 'light' : 'dark';
    this.theme.set(theme);
    this.document.documentElement.dataset['theme'] = theme;
  }

  dismissToast(id: string): void {
    this.toasts.update(toasts => toasts.filter(toast => toast.id !== id));
  }

  submitStart(text: string): void {
    this.toast(this.startMode() === 'lead' ? `Started a lead: ${text.slice(0, 48)}` : `Started a task: ${text.slice(0, 48)}`);
    this.draft.set('');
  }

  rowTitle(lead: LeadRowView): string { return lead.title; }

  private focusedDecision(): Decision | null {
    if (this.scene() === 'queue') return this.queueDecision();
    return this.selectedLead() === 'checkout' ? this.couponDecision : null;
  }

  private settle(id: string): void {
    this.settledDecisions.update(set => new Set(set).add(id));
  }

  private setLifecycle(id: string, lifecycle: DecisionLifecycle): void {
    this.lifecycles.update(map => new Map(map).set(id, lifecycle));
  }

  private projectOf(item: NeedsYouItem): string | undefined {
    if (item.kind === 'decision') return item.decision.lead.project?.name;
    if (item.kind === 'stuck') return item.stuck.lead.project?.name;
    return this.manualTasks().find(task => task.id === item.taskId)?.project?.name;
  }

  private toast(message: string): void {
    const id = `toast-${Date.now()}-${this.toasts().length}`;
    this.toasts.update(toasts => [...toasts, { id, title: message, glyph: 'done' }]);
    this.later(() => this.dismissToast(id), 6000);
  }

  private roomForPanel(): boolean {
    return (this.document.defaultView?.innerWidth ?? 1440) >= 1280;
  }

  private later(run: () => void, delay: number): void {
    const timer = setTimeout(() => { this.timers.delete(timer); run(); }, delay);
    this.timers.add(timer);
  }
}
