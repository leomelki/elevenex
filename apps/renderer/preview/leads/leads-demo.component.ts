import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { AppShellComponent } from '../../src/app/shell/app-shell.component';
import { ProjectRailComponent } from '../../src/app/tasks/projects/project-rail.component';
import { StatusSummaryComponent } from '../../src/app/tasks/projects/status-summary.component';
import { TaskListComponent } from '../../src/app/tasks/outline/task-list.component';
import { SessionRowComponent } from '../../src/app/tasks/outline/session-row.component';
import { TaskHeaderComponent } from '../../src/app/tasks/lifecycle/task-header.component';
import { PanelTabsComponent } from '../../src/app/tasks/navigation/panel-tabs.component';
import { TitleIslandComponent } from '../../src/app/machines/title-island.component';
import { IslandNameComponent } from '../../src/app/machines/island-name.component';
import { ComposerComponent } from '../../src/app/conversation/composer/composer.component';
import { MessageComponent } from '../../src/app/conversation/chat/message.component';
import { TurnComponent } from '../../src/app/conversation/turns/turn.component';
import { MarkdownComponent } from '../../src/app/conversation/markdown/markdown.component';
import { QuestionCardComponent } from '../../src/app/conversation/decisions/question-card.component';
import { AgentAssignmentComponent } from '../../src/app/conversation/agents/agent-assignment.component';
import {
  ButtonComponent, FoldComponent, IconButtonComponent, IconComponent, KbdComponent, StatusGlyphComponent, TickerComponent, ToastStackComponent,
  TooltipDirective, type ToastNotice,
} from '../../src/app/ui';
import type { PanelTab, ProjectMark, StatusCounts, SummaryStatus, TaskOutline, TaskSession } from '../../src/app/tasks/task.models';
import type { AgentConfig, PermissionChoice, WorkStep } from '../../src/app/conversation/conversation.models';
import type { Machine } from '../../src/app/machines/machine.models';
import type { SessionAgentSender } from '@elevenex/shared';
import { LeadTasksComponent } from './lead-tasks.component';
import { DecisionCardComponent } from './decision-card.component';
import { LeadHeaderComponent } from './lead-header.component';
import { LeadMarkComponent } from './lead-mark.component';
import { LeadOutlineComponent } from './lead-outline.component';
import { LeadPlanComponent } from './lead-plan.component';
import { LeadWakeComponent } from './lead-wake.component';
import { WorkStartComponent, type WorkMode } from './work-start.component';
import { AUTONOMY_DETAILS, AUTONOMY_LABELS, type Decision, type DecisionAnswer, type LeadAutonomy, type LeadSummary, type LeadTask, type WakeEvent } from './lead.models';
import {
  ANGULAR_REPORTS, CHECKOUT_TASKS, CLAUDE, COUPON_STEPS, COUPONS_ASK, DECISIONS, E2E_ASK, E2E_REPORT, FLAKY_LEAD_TASK, HANDED_EVENT, LEADS, MANUAL_TASKS,
  PLAN_STEPS, PROJECTS, RETRIES_REPORT, TOOK_EVENT,
} from './leads.fixture';

type Scene = 'lead' | 'decision' | 'start' | 'session';

/** A lead turn that arrives while you watch: what woke it, then its work and answer. */
interface LiveTurn {
  readonly id: string;
  readonly leadId: string;
  readonly events: readonly WakeEvent[];
  readonly steps: readonly WorkStep[];
  readonly answer: string;
  readonly status: 'live' | 'done';
  readonly duration: number;
}

/** A lead started from the study's start screen. */
interface NewLeadChat {
  readonly id: string;
  readonly goal: string;
  readonly planned: boolean;
  readonly started: boolean;
}

/**
 * One row of Needs you. Decisions come from leads and open alone in the main
 * area with their brief; questions from sessions you drive open in their
 * session, as they do today. One list, oldest first.
 */
interface NeedRow {
  readonly id: string;
  readonly kind: 'decision' | 'session';
  readonly title: string;
  readonly context: string;
  readonly project: string;
  readonly taskId?: string;
}

/** Who a task belongs to, as the session view needs it. */
interface SessionView {
  readonly taskId: string;
  readonly title: string;
  readonly project: ProjectMark;
  readonly branch?: string;
  readonly diff?: { readonly add: number; readonly del: number };
  readonly lead: LeadSummary | null;
  /** The lead you took this task over from. */
  readonly tookFrom: LeadSummary | null;
}

const PAYMENTS = PROJECTS[0]!;

/**
 * Design study: leads (orchestrator agents) composed into the real shell, next
 * to the tasks you drive yourself. Scenes and scripted events let the motion
 * and states be reviewed; nothing here talks to a platform.
 */
@Component({
  selector: 'ex-leads-demo',
  imports: [
    AppShellComponent, ProjectRailComponent, StatusSummaryComponent, TaskListComponent, SessionRowComponent, TaskHeaderComponent,
    PanelTabsComponent, TitleIslandComponent, IslandNameComponent, ComposerComponent, MessageComponent, TurnComponent,
    MarkdownComponent, QuestionCardComponent, AgentAssignmentComponent, ButtonComponent, FoldComponent, IconButtonComponent,
    IconComponent, KbdComponent, StatusGlyphComponent, TickerComponent, ToastStackComponent, TooltipDirective, LeadTasksComponent,
    DecisionCardComponent, LeadHeaderComponent, LeadMarkComponent, LeadOutlineComponent, LeadPlanComponent, LeadWakeComponent,
    WorkStartComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './leads-demo.component.html',
  styleUrl: './leads-demo.component.css',
  host: { '(document:keydown)': 'shortcut($event)' },
})
export class LeadsDemoComponent {
  private readonly document = inject(DOCUMENT);
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  readonly machine: Machine = { id: 'local', name: 'This Mac', kind: 'local', conn: 'live', color: 'pine' };
  readonly projects = PROJECTS;
  readonly retriesReport = [RETRIES_REPORT];
  readonly couponsAsk = [COUPONS_ASK];
  readonly angularReports = ANGULAR_REPORTS;
  readonly planSteps = PLAN_STEPS;
  readonly couponSteps = COUPON_STEPS;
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
  readonly sessionTabs: readonly PanelTab[] = [
    { id: 'changes', label: 'Changes', icon: 'changes' },
    { id: 'terminal', label: 'Terminal', icon: 'terminal' },
    { id: 'browser', label: 'Browser', icon: 'globe' },
  ];
  readonly leadSender: SessionAgentSender = {
    purpose: 'assignment',
    session: { sessionId: 1, title: 'Checkout revamp', selection: { provider: 'claude', model: 'Opus' } },
  };

  readonly scene = signal<Scene>('lead');
  readonly leads = signal<readonly LeadSummary[]>(LEADS);
  readonly manualTasks = signal<readonly TaskOutline[]>(MANUAL_TASKS);
  readonly selectedLead = signal('checkout');
  readonly selectedTask = signal<string | null>(null);
  readonly panelOpen = signal(true);
  readonly panel = signal('tasks');
  readonly autonomy = signal<LeadAutonomy>('auto');
  readonly answers = signal<ReadonlyMap<string, DecisionAnswer>>(new Map());
  readonly answeredQuestions = signal<ReadonlySet<string>>(new Set());
  readonly currentDecision = signal<string | null>(DECISIONS[0]!.id);
  readonly liveTurns = signal<readonly LiveTurn[]>([]);
  readonly newLead = signal<NewLeadChat | null>(null);
  readonly filter = signal<SummaryStatus | null>(null);
  readonly draft = signal('');
  readonly startMode = signal<WorkMode>('lead');
  readonly needsExpanded = signal(false);
  readonly toasts = signal<readonly ToastNotice[]>([]);
  readonly theme = signal<'light' | 'dark'>(this.document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light');
  readonly e2eAsked = signal(false);
  readonly e2eDone = signal(false);
  /** You gave Fix flaky checkout test to Checkout revamp. */
  readonly handed = signal(false);
  /** You took Remove legacy coupon flow over from Checkout revamp. */
  readonly tookOver = signal(false);
  readonly closedLeads = signal<ReadonlySet<string>>(new Set());

  readonly decisions = DECISIONS;
  /** A decision whose task you took over is withdrawn: its question is the session's again. */
  readonly pending = computed(() => DECISIONS.filter(decision =>
    !this.answers().has(decision.id) && !(decision.id === 'coupons-v1' && this.tookOver()) && !this.closedLeads().has(decision.leadId)));
  readonly visibleLeads = computed(() => this.leads().filter(lead => !this.closedLeads().has(lead.id)));
  readonly lead = computed(() => this.leads().find(lead => lead.id === this.selectedLead()) ?? this.leads()[0]!);
  readonly leadDecisions = computed(() => this.pending().filter(decision => decision.leadId === this.selectedLead()));
  readonly decision = computed(() => DECISIONS.find(decision => decision.id === this.currentDecision()) ?? null);
  readonly needs = computed<readonly NeedRow[]>(() => {
    const rows: NeedRow[] = this.pending().map(decision => ({
      id: decision.id, kind: 'decision', title: decision.question, project: decision.project.name,
      context: decision.from ? `${decision.leadTitle} · ${decision.from.title}` : decision.leadTitle,
    }));
    for (const task of this.manualTasks()) {
      for (const session of task.sessions) {
        if (session.status === 'attention') rows.push({ id: session.id, kind: 'session', title: session.title, context: `${task.project?.name ?? ''} · ${task.title}`, project: task.project?.name ?? '', taskId: task.id });
      }
    }
    return rows;
  });
  readonly queuePosition = computed(() => {
    const pending = this.pending();
    const index = pending.findIndex(decision => decision.id === this.currentDecision());
    return { index: index < 0 ? pending.length : index + 1, total: pending.length };
  });
  readonly leadRunning = computed(() => this.liveTurns().some(turn => turn.leadId === this.selectedLead() && turn.status === 'live'));
  readonly watching = computed(() => this.lead().tasks.filter(task => !task.planned && !task.released && task.status === 'running'));
  readonly selectedTurns = computed(() => this.liveTurns().filter(turn => turn.leadId === this.selectedLead()));
  readonly counts = computed<StatusCounts>(() => {
    const leadTasks = this.visibleLeads().flatMap(lead => lead.tasks).filter(task => !task.planned && !task.released);
    const manual = this.manualTasks().flatMap(task => task.sessions);
    return {
      attention: this.needs().length,
      running: leadTasks.filter(task => task.status === 'running').length + manual.filter(session => session.status === 'running').length,
      review: this.visibleLeads().filter(lead => lead.unread).length,
      done: leadTasks.filter(task => task.status === 'done').length + manual.filter(session => session.status === 'done').length,
    };
  });
  readonly railProjects = computed(() => this.projects.map(project => ({
    ...project,
    attention: this.needs().filter(row => row.project === project.name).length || undefined,
  })));
  readonly couponAnswer = computed(() => this.answers().get('coupons-v1') ?? null);
  readonly couponQuestionAnswers = computed(() => {
    const answer = this.couponAnswer();
    return answer ? { question: [answer.choice] } : undefined;
  });
  readonly couponOptions = DECISIONS[0]!.options.map(option => ({ label: option.label, detail: option.detail, recommended: option.suggested }));
  readonly limitOptions = [
    { label: 'Same limit for every tier', detail: '10 refunds an hour per merchant. Simplest; may block large merchants.' },
    { label: 'Scale with the tier', detail: 'Starter 10, Growth 50, Enterprise 200 an hour.', recommended: true },
  ];
  readonly couponAgent: AgentConfig = { mark: 'CX', harness: 'Codex', model: 'GPT-5', thinking: 'High', context: 0.41 };
  readonly couponAgentSteps: readonly WorkStep[] = [
    { id: 'search', kind: 'search', detail: 'coupons/v1', status: 'done', meta: '23 results' },
    { id: 'edit', kind: 'edit', detail: 'payments/coupons/', status: 'done', diff: { add: 210, del: 640 } },
    { id: 'test', kind: 'test', detail: 'pnpm test --filter payments', status: 'done', result: '311/311 passed' },
    { id: 'ask', kind: 'say', text: 'One live caller of /v1/coupons remains. The assignment says to ask before breaking a client.' },
  ];
  readonly flakySteps: readonly WorkStep[] = [
    { id: 'run', kind: 'test', detail: 'pnpm test checkout.spec --repeat 50', status: 'done', result: '47/50 passed' },
    { id: 'read', kind: 'read', detail: 'checkout/session.ts', status: 'done' },
    { id: 'edit', kind: 'edit', detail: 'checkout/session.ts', status: 'done', diff: { add: 92, del: 35 } },
  ];

  /** Task mode names the branch from the draft, as New task does from its name. */
  readonly branchName = computed(() => {
    const words = this.draft().toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 4);
    return words.length ? `feat/${words.join('-')}` : '';
  });
  /** A draft with several separate asks, or a long one, reads like a lead's goal. */
  readonly draftLooksLikeGoal = computed(() => {
    const text = this.draft().trim();
    const parts = text.split(/\n|;|\.\s|,\s*(?:and\s+)?|\s+and\s+(?=[a-z]+\s)/i).filter(part => part.trim().split(/\s+/).length >= 3);
    return parts.length >= 3 || text.length > 180;
  });
  readonly sessionView = computed<SessionView | null>(() => {
    const id = this.selectedTask();
    if (!id) return null;
    const leadTaskOf = (lead: LeadSummary) => lead.tasks.find(task => task.id === id);
    const owner = this.leads().find(lead => leadTaskOf(lead) && !leadTaskOf(lead)!.released) ?? null;
    const task = owner ? leadTaskOf(owner)! : null;
    if (task && owner) return { taskId: id, title: task.title, project: owner.project, branch: task.branch, diff: task.diff, lead: owner, tookFrom: null };
    const manual = this.manualTasks().find(item => item.id === id);
    if (!manual) return null;
    const tookFrom = this.leads().find(lead => leadTaskOf(lead)?.released) ?? null;
    const released = tookFrom ? leadTaskOf(tookFrom) : undefined;
    return {
      taskId: id, title: manual.title, project: manual.project ?? PAYMENTS,
      branch: released?.branch ?? (id === 'flaky' ? 'fix/flaky-checkout' : id === 'limits' ? 'feat/refund-limits' : this.branchName() || 'feat/new-task'),
      diff: released?.diff ?? manual.sessions[0]?.diff, lead: null, tookFrom: id === 'coupons' ? tookFrom : null,
    };
  });
  readonly sessionLead = computed(() => this.sessionView()?.lead ?? null);
  readonly panelLead = computed(() => this.scene() === 'session' ? this.sessionLead() : this.lead());

  constructor() {
    inject(DestroyRef).onDestroy(() => { for (const timer of this.timers) clearTimeout(timer); });
  }

  /** Needs you rows reuse SessionRow's two-line shortcut. */
  needRow(row: NeedRow): TaskSession {
    return { id: row.id, title: row.title, status: 'attention' };
  }

  openNeed(row: NeedRow): void {
    if (row.kind === 'decision') this.openDecision(row.id);
    else if (row.taskId) this.openSession(row.taskId);
  }

  isNeedSelected(row: NeedRow): boolean {
    return row.kind === 'decision' ? this.scene() === 'decision' && this.currentDecision() === row.id : this.scene() === 'session' && this.selectedTask() === row.taskId;
  }

  show(scene: Scene): void {
    this.scene.set(scene);
    if (scene === 'lead') { this.selectedTask.set(null); this.panelOpen.set(this.roomForPanel()); this.panel.set('tasks'); }
    if (scene === 'decision') { this.panelOpen.set(false); this.currentDecision.set(this.pending()[0]?.id ?? null); }
    if (scene === 'start') { this.panelOpen.set(false); this.selectedTask.set(null); }
    if (scene === 'session') { this.selectedLead.set('checkout'); this.openSession('coupons'); }
  }

  /** ⌘N and ⌘L open the same start screen in either mode; ⌘I goes through Needs you. */
  shortcut(event: KeyboardEvent): void {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === 'n' || key === 'l') { event.preventDefault(); this.newWork(key === 'n' ? 'task' : 'lead'); }
    else if (key === 'i') { event.preventDefault(); this.show('decision'); }
  }

  newWork(mode: WorkMode): void {
    this.startMode.set(mode);
    this.show('start');
  }

  selectLead(id: string): void {
    this.selectedLead.set(id);
    this.selectedTask.set(null);
    this.scene.set('lead');
    this.panelOpen.set(this.roomForPanel());
    this.panel.set('tasks');
    this.leads.update(leads => leads.map(lead => lead.id === id && lead.unread ? { ...lead, unread: false, status: 'done' } : lead));
  }

  selectLeadTask(event: { readonly leadId: string; readonly taskId: string }): void {
    this.selectedLead.set(event.leadId);
    this.openSession(event.taskId);
  }

  openSession(taskId: string): void {
    this.selectedTask.set(taskId);
    this.scene.set('session');
    const led = this.leads().some(lead => lead.tasks.some(task => task.id === taskId && !task.released));
    this.panel.set(led ? 'tasks' : 'changes');
    this.panelOpen.set(led && this.roomForPanel());
  }

  openDecision(id: string): void {
    this.currentDecision.set(id);
    this.scene.set('decision');
    this.panelOpen.set(false);
  }

  step(direction: 1 | -1): void {
    const pending = this.pending();
    if (!pending.length) return;
    const index = pending.findIndex(decision => decision.id === this.currentDecision());
    const next = pending[(index + direction + pending.length) % pending.length];
    if (next) this.currentDecision.set(next.id);
  }

  answer(decision: Decision, answer: DecisionAnswer): void {
    this.answers.update(answers => new Map(answers).set(decision.id, answer));
    this.leads.update(leads => leads.map(lead => lead.id !== decision.leadId ? lead : {
      ...lead,
      decisions: Math.max(0, lead.decisions - 1),
      line: lead.id === 'checkout' ? '2 working' : lead.id === 'angular' ? 'Merging 3 PRs' : 'Back to work',
      tasks: lead.tasks.map(task => task.title !== decision.from?.title ? task : {
        ...task, status: 'running', time: 'now', line: answer.choice.startsWith('Keep') ? 'Adding the v1 shim' : answer.choice.startsWith('Silence') ? 'Silencing IOS-8812 until 4.2' : 'Removing the v1 route',
      }),
    }));
    if (decision.id === 'coupons-v1') {
      this.queueTurn({
        id: 'answered', leadId: 'checkout', events: [],
        steps: [{ id: 'msg', kind: 'tool', icon: 'chat', verb: 'Messaged', detail: 'Remove legacy coupon flow', status: 'done' }],
        answer: answer.delegated
          ? 'Went with my suggestion: **keep it behind a shim**. The coupon agent is adding it now.'
          : `Told **Remove legacy coupon flow**: ${answer.choice.toLowerCase()}. It's back at work.`,
      }, 900);
    }
    if (decision.id === 'merge-angular') this.finishAngular(answer);
    if (this.scene() === 'decision') {
      this.later(() => this.currentDecision.set(this.pending()[0]?.id ?? null), 1100);
    }
  }

  /** Answering in the agent's own session resolves the same decision everywhere. */
  answerFromSession(answers: Readonly<Record<string, readonly string[]>>): void {
    const choice = answers['question']?.[0];
    if (!choice) return;
    if (this.tookOver()) { this.answerOwnQuestion('coupons', 'coupons'); return; }
    this.answer(DECISIONS[0]!, { choice, note: '', delegated: false, remember: false });
  }

  /** A question in a session you drive: answering clears it from Needs you. */
  answerOwnQuestion(taskId: string, sessionId: string): void {
    this.answeredQuestions.update(set => new Set(set).add(sessionId));
    this.manualTasks.update(tasks => tasks.map(task => task.id !== taskId ? task : {
      ...task, sessions: task.sessions.map(session => session.id === sessionId ? { ...session, status: 'running' } : session),
    }));
  }

  setAutonomy(value: string): void {
    if (value === 'ask' || value === 'auto' || value === 'full') this.autonomy.set(value);
  }

  /** Scripted: the E2E agent asks its lead, which answers on its own. */
  agentAsks(): void {
    if (this.e2eAsked()) return;
    this.e2eAsked.set(true);
    this.patchTask('checkout', 'e2e', { askedLead: true, line: 'Asked the lead: staging keys or local mocks?' });
    this.setLead('checkout', { status: 'running', line: 'Answering E2E checkout tests' });
    this.queueTurn({
      id: 'e2e-ask', leadId: 'checkout', events: [E2E_ASK],
      steps: [
        { id: 'read-guide', kind: 'read', detail: 'docs/testing.md', status: 'done' },
        { id: 'answer', kind: 'tool', icon: 'chat', verb: 'Answered', detail: 'E2E checkout tests', status: 'done' },
      ],
      answer: 'Answered **E2E checkout tests** myself: use the local mocks. The testing guide keeps staging keys in CI only.',
    }, 0, () => {
      this.patchTask('checkout', 'e2e', { askedLead: false, line: 'Writing the 3DS challenge spec against mocks' });
      this.setLead('checkout', { status: 'done', line: this.checkoutLine() });
    });
  }

  /** Scripted: the E2E agent finishes; its report wakes the lead. */
  agentReports(): void {
    if (this.e2eDone()) return;
    this.e2eDone.set(true);
    this.patchTask('checkout', 'e2e', { status: 'done', askedLead: false, time: 'now', line: '3 specs added; 64/64 pass.', diff: { add: 212, del: 3 }, pr: '#486' });
    this.setLead('checkout', { status: 'running', line: 'Reading E2E checkout tests’ report' });
    this.queueTurn({
      id: 'e2e-done', leadId: 'checkout', events: [E2E_REPORT], steps: [],
      answer: this.couponAnswer() || this.tookOver()
        ? 'E2E is in: three specs, 64 of 64 pass, **PR #486**. Starting the docs now.'
        : 'E2E is in: three specs, 64 of 64 pass, **PR #486**. The docs start once you decide on coupons.',
    }, 0, () => this.setLead('checkout', { status: 'review', line: this.checkoutLine() }));
  }

  /** Scripted: you give one of your tasks to a lead (Task actions › Give to a lead, or drag it onto the lead). */
  giveTask(): void {
    if (this.handed()) return;
    this.handed.set(true);
    this.manualTasks.update(tasks => tasks.filter(task => task.id !== 'flaky'));
    this.leads.update(leads => leads.map(lead => lead.id !== 'checkout' ? lead : { ...lead, tasks: [...lead.tasks, FLAKY_LEAD_TASK] }));
    this.toast({ id: 'handed', title: 'Checkout revamp leads Fix flaky checkout test', detail: 'Its agent and session stay as they are.', action: 'Undo', glyph: 'done' });
    this.queueTurn({
      id: 'handed', leadId: 'checkout', events: [HANDED_EVENT],
      steps: [{ id: 'msg', kind: 'tool', icon: 'chat', verb: 'Messaged', detail: 'Fix flaky checkout test', status: 'done' }],
      answer: 'Took **Fix flaky checkout test**. Its agent keeps going; I asked it to stop at 50 green runs in a row and report to me.',
    }, 300, () => this.setLead('checkout', { status: 'done', line: this.checkoutLine() }));
  }

  /** You take a lead's task over: it becomes yours and moves to your Tasks. */
  takeOver(taskId: string): void {
    if (taskId !== 'coupons' || this.tookOver()) return;
    const open = !this.couponAnswer();
    this.tookOver.set(true);
    this.patchTask('checkout', 'coupons', { released: true });
    if (open) this.setLead('checkout', { decisions: 0 });
    this.manualTasks.update(tasks => [{
      id: 'coupons', title: 'Remove legacy coupon flow', project: PAYMENTS, stage: 'active',
      sessions: [{ id: 'coupons', title: 'Remove legacy coupon flow', status: open ? 'attention' : 'running', diff: { add: 210, del: 640 } }],
    }, ...tasks.filter(task => task.id !== 'coupons')]);
    this.toast({ id: 'took', title: 'Remove legacy coupon flow is yours now', detail: 'Checkout revamp no longer leads it.', action: 'Undo', glyph: 'done' });
    this.queueTurn({
      id: 'took', leadId: 'checkout', events: [TOOK_EVENT], steps: [],
      answer: open ? 'Noted: you have the coupon question now, so I withdrew it from Needs you. The docs task waits on that task either way.' : 'Noted. The docs task waits on that task either way.',
    }, 300, () => this.setLead('checkout', { line: this.checkoutLine() }));
  }

  /** Give a task back to the lead you took it from. */
  giveBack(): void {
    if (!this.tookOver()) return;
    this.tookOver.set(false);
    this.patchTask('checkout', 'coupons', { released: false });
    this.manualTasks.update(tasks => tasks.filter(task => task.id !== 'coupons'));
    if (!this.couponAnswer()) this.setLead('checkout', { decisions: 1 });
    this.setLead('checkout', { line: this.checkoutLine() });
    this.liveTurns.update(turns => turns.filter(turn => turn.id !== 'took'));
  }

  undo(id: string): void {
    if (id === 'took') this.giveBack();
    if (id === 'handed') {
      this.handed.set(false);
      this.manualTasks.update(tasks => [MANUAL_TASKS[0]!, ...tasks.filter(task => task.id !== 'flaky')]);
      this.leads.update(leads => leads.map(lead => lead.id !== 'checkout' ? lead : { ...lead, tasks: lead.tasks.filter(task => task.id !== 'flaky') }));
      this.liveTurns.update(turns => turns.filter(turn => turn.id !== 'handed'));
    }
    if (id === 'closed') this.closedLeads.set(new Set());
    this.dismissToast(id);
  }

  closeLead(id: string): void {
    const title = this.leads().find(lead => lead.id === id)?.title ?? 'Lead';
    this.closedLeads.update(set => new Set(set).add(id));
    this.toast({ id: 'closed', title: `Closed ${title}`, detail: 'Its tasks, branches and chat stay in Closed.', action: 'Undo', glyph: 'done' });
    this.selectLead('checkout');
  }

  dismissToast(id: string): void {
    this.toasts.update(list => list.filter(item => item.id !== id));
  }

  reset(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.leads.set(LEADS);
    this.manualTasks.set(MANUAL_TASKS);
    this.answers.set(new Map());
    this.answeredQuestions.set(new Set());
    this.liveTurns.set([]);
    this.toasts.set([]);
    this.closedLeads.set(new Set());
    this.e2eAsked.set(false);
    this.e2eDone.set(false);
    this.handed.set(false);
    this.tookOver.set(false);
    this.newLead.set(null);
    this.draft.set('');
    this.selectedLead.set('checkout');
    this.show('lead');
  }

  /** The start screen's composer: a task opens its session; a lead opens its chat and plans. */
  submitStart(text: string): void {
    if (this.startMode() === 'lead') this.startLead(text);
    else this.startTask(text);
  }

  startTask(goal: string): void {
    const title = this.shorten(goal.trim());
    if (!title) return;
    this.manualTasks.update(tasks => [{ id: 'new-task', title, project: PAYMENTS, stage: 'active', sessions: [{ id: 'new-task', title, status: 'running' }] }, ...tasks.filter(task => task.id !== 'new-task')]);
    this.openSession('new-task');
  }

  startLead(goal: string): void {
    const text = goal.trim();
    if (!text) return;
    const id = 'new-lead';
    this.leads.update(leads => [...leads.filter(lead => lead.id !== id), {
      id, title: this.shorten(text), project: PAYMENTS, status: 'running', autonomy: this.autonomy(), decisions: 0, line: 'Reading the code', tasks: [],
    }]);
    this.newLead.set({ id, goal: text, planned: false, started: false });
    this.selectedLead.set(id);
    this.scene.set('lead');
    this.panelOpen.set(false);
    this.later(() => {
      this.newLead.update(chat => chat && { ...chat, planned: true });
      const tasks = CHECKOUT_TASKS.map(task => ({ ...task, status: 'queued' as const, line: task.brief ?? '', diff: undefined, pr: undefined, time: undefined, askedLead: false }));
      this.setLead(id, { status: this.autonomy() === 'ask' ? 'attention' : 'running', line: this.autonomy() === 'ask' ? 'Plan ready for you' : 'Starting 3 tasks', tasks });
      if (this.autonomy() !== 'ask') this.later(() => this.startPlan(), 900);
    }, 1600);
  }

  startPlan(): void {
    this.newLead.update(chat => chat && { ...chat, started: true });
    this.leads.update(leads => leads.map(lead => lead.id !== 'new-lead' ? lead : {
      ...lead, status: 'done', line: '3 working',
      tasks: lead.tasks.map(task => task.planned ? task : { ...task, status: 'running', time: 'now', line: 'Starting' }),
    }));
    this.later(() => this.panelOpen.set(this.roomForPanel()), 400);
  }

  toggleTheme(): void {
    const theme = this.theme() === 'dark' ? 'light' : 'dark';
    this.theme.set(theme);
    this.document.documentElement.dataset['theme'] = theme;
  }

  private finishAngular(answer: DecisionAnswer): void {
    const merge = answer.choice.startsWith('Merge all') || answer.delegated;
    this.setLead('angular', { status: 'running', line: merge ? 'Merging 3 PRs' : 'Keeping 3 PRs up to date' });
    this.queueTurn({
      id: 'angular-done', leadId: 'angular', events: [],
      steps: merge ? [{ id: 'merge', kind: 'tool', icon: 'merged', verb: 'Merged', detail: '#1931, #1932, #1933', status: 'done' }] : [],
      answer: merge
        ? 'Merged **#1931**, **#1932** and **#1933**. `main` is on Angular 22 with zoneless change detection, and CI is green.'
        : 'Keeping the three PRs open and rebased on `main`. Tell me when to merge.',
    }, 800, () => this.setLead('angular', merge
      ? { status: 'done', line: 'Done · 3 PRs merged', finished: true, tasks: this.leads().find(lead => lead.id === 'angular')!.tasks.map(task => ({ ...task, line: 'Merged' })) }
      : { status: 'done', line: '3 PRs open, up to date' }));
  }

  private checkoutLine(): string {
    const lead = this.leads().find(item => item.id === 'checkout');
    if (!lead) return '';
    const tasks = lead.tasks.filter(task => !task.planned && !task.released);
    const working = tasks.filter(task => task.status === 'running' || task.askedLead).length;
    const yours = this.pending().filter(decision => decision.leadId === 'checkout').length;
    return [yours && `${yours} decision`, working && `${working} working`].filter(Boolean).join(' · ') || 'Docs next';
  }

  private shorten(text: string): string {
    return text.length > 34 ? `${text.slice(0, 32).trimEnd()}…` : text;
  }

  private toast(notice: ToastNotice): void {
    this.toasts.update(list => [...list.filter(item => item.id !== notice.id), notice]);
  }

  /** The side panel opens with a lead only when the chat keeps a readable width beside it. */
  private roomForPanel(): boolean {
    return (this.document.defaultView?.innerWidth ?? 1440) >= 1280;
  }

  private queueTurn(turn: Omit<LiveTurn, 'status' | 'duration'>, delay: number, settled?: () => void): void {
    this.later(() => {
      this.liveTurns.update(turns => [...turns.filter(item => item.id !== turn.id), { ...turn, status: 'live', duration: 0 }]);
      this.later(() => {
        this.liveTurns.update(turns => turns.map(item => item.id === turn.id ? { ...item, status: 'done', duration: 14 } : item));
        settled?.();
      }, 1800);
    }, delay);
  }

  private patchTask(leadId: string, taskId: string, patch: Partial<LeadTask>): void {
    this.leads.update(leads => leads.map(lead => lead.id !== leadId ? lead : {
      ...lead, tasks: lead.tasks.map(task => task.id === taskId ? { ...task, ...patch } : task),
    }));
  }

  private setLead(id: string, patch: Partial<LeadSummary>): void {
    this.leads.update(leads => leads.map(lead => lead.id === id ? { ...lead, ...patch } : lead));
  }

  private later(run: () => void, delay: number): void {
    const timer = setTimeout(() => { this.timers.delete(timer); run(); }, delay);
    this.timers.add(timer);
  }
}
