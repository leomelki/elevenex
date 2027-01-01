import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, filter, firstValueFrom, timeout } from 'rxjs';
import type { BackendResult, DeskRequest, LeadAnswer, LeadCard, LeadCommand, LeadDetail, LeadGoal, LeadLimits, LeadLive, LeadOption, LeadReceipt, LeadTarget, SessionChatPage, WorkspaceChange, WorkspaceRepository, WorkspaceTask } from '@elevenex/shared';
import { BACKEND_API } from '../backend/backend-client.service';
import { WorkspaceStore } from '../workspace/workspace.store';
import { LeadTravel } from './lead-travel';
import { aboutQuestion, aboutResult, workerRow } from './lead-view';

export const initialLimits: LeadLimits = { parallel: 3, assignments: 24, integrate: true, builder: null, investigator: null, verifier: null };

export function rankQuestions(cards: readonly LeadCard[]): LeadCard[] {
  return cards.filter(card => card.question && !card.paused && !card.question.deferred).sort((a, b) => {
    const x = a.question!, y = b.question!;
    return Number(y.urgent) - Number(x.urgent) || y.blocked - x.blocked || x.created - y.created || a.task - b.task;
  });
}

export type LeadTab = 'Question' | 'Result' | 'Conversation';
export type LeadExtra = 'limits' | 'subtask' | 'promote';

/** Something said to a lead without leaving the page, and what came back. */
export interface Asked extends LeadTarget { readonly question: string; readonly text: string; readonly reply: string; readonly waiting: boolean }
/** An answer given on the Desk. The next question is already in front of the person. */
export interface Answered extends LeadTarget { readonly question: string; readonly title: string; readonly chosen: string; readonly undo: boolean }
/** Where a new piece of work is on its way to an agent. */
export type StartPhase = 'branch' | 'workspace' | 'brief';

/** What the agent wrote back to this text, from the newest part of its conversation. */
export function replyTo(page: SessionChatPage, text: string): string {
  const said = text.trim();
  for (let index = page.items.length - 1; index >= 0; index--) {
    const item = page.items[index]!;
    if (item.kind !== 'user' || item.text.trim() !== said) continue;
    const next = page.items.findIndex((other, at) => at > index && other.kind === 'user');
    const after = item.completedTurn?.reply ?? page.items.slice(index + 1, next < 0 ? undefined : next);
    return after.filter(row => row.kind === 'assistant' && row.text.trim()).at(-1)?.text.trim() ?? '';
  }
  return '';
}
const KEPT_PLANS = 8;

/** One machine, one visible plan. Never infer ownership from task names or the current page. */
@Injectable()
export class LeadStore {
  readonly workspace = inject(WorkspaceStore);
  private readonly api = inject(BACKEND_API);
  private readonly destroy = inject(DestroyRef);
  readonly cards = signal<readonly LeadCard[]>([]);
  readonly more = signal(false);
  /** The first answer arrived, whatever it was. Until then nobody can tell whose a task is. */
  readonly known = signal(false);
  /** Conversations at work, of every lead. Follows the workspace after the first read. */
  private readonly running = signal<ReadonlySet<number> | null>(null);
  readonly requests = signal<readonly DeskRequest[]>([]);
  readonly moreRequests = signal(false);
  readonly count = computed(() => this.questions().length + this.requests().length);
  readonly busy = signal(false);
  readonly phase = signal<StartPhase | null>(null);
  private readonly starting = computed(() => this.phase() !== null);
  /** Plain keys that no field, menu or dialog took. Whoever uses one prevents its default. */
  readonly keys = new Subject<KeyboardEvent>();
  private readonly travel = inject(LeadTravel, { optional: true });
  readonly loading = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly creating = signal(false);
  readonly project = computed(() => this.workspace.activeProject());
  readonly visible = computed(() => this.cards().filter(c => this.project() === 'all' || String(c.project) === this.project()));
  readonly questions = computed(() => rankQuestions(this.cards()));
  readonly desk = computed(() => !this.workspace.chatOpen() && !this.workspace.pendingTask() && !this.workspace.closed());
  readonly current = computed(() => {
    if (this.desk()) {
      const id = this.workspace.deskQuestion();
      return id ? this.cards().find(c => c.question?.id === id) ?? null : null;
    }
    const task = this.workspace.selected()?.taskId;
    return this.cards().find(c => c.task === task || c.children.some(w => w.task === task)) ?? null;
  });
  readonly lead = computed(() => !!this.current() && this.workspace.selected()?.sessionId === this.current()?.session);
  private readonly detail = signal<LeadDetail | null>(null);
  readonly goal = computed(() => this.detail()?.goal.task === this.current()?.task ? this.detail()?.goal ?? null : null);
  readonly composerOnly = computed(() => this.lead() && !!this.goal() && this.tab() !== 'Conversation');
  readonly context = computed(() => {
    const goal = this.goal();
    if (!goal || !this.lead()) return '';
    if (this.tab() === 'Question' && goal.question) return aboutQuestion(goal.question.choice.title);
    if (this.tab() === 'Result') return aboutResult(goal.proof?.candidate ?? goal.candidate);
    return '';
  });
  readonly worker = computed(() => this.goal()?.workers.find(w => w.task === this.workspace.selected()?.taskId));
  readonly assigned = computed(() => this.worker()?.session ?? this.current()?.session);
  /** Why nothing can be sent here now, in the words of the person who wants to. */
  readonly reserved = computed(() => {
    if (!this.current()) return '';
    const goal = this.goal(), worker = this.worker();
    if (!goal) return 'Reading the plan';
    if (goal.paused) return 'Paused with its goal. Resume the lead to continue here';
    if (this.workspace.selected()?.sessionId !== this.assigned()) return 'An earlier conversation. The work goes on in the assigned one';
    if (!worker || worker.state === 'assigned') return '';
    if (worker.state === 'held') return 'Yours. Hand it back to continue here';
    if (worker.state === 'integrated' || worker.state === 'checked') return 'Finished. Tell the lead if something should change';
    if (worker.state === 'returned') return 'Back with the lead, who looks at the result';
    return worker.state === 'planned' ? 'The lead starts this when it is ready. Take over to begin yourself' : 'The lead decides what happens next. Take over to continue yourself';
  });
  /** A builder that is not finished can be stopped and continued by hand. */
  readonly canTake = computed(() => {
    const worker = this.worker();
    return worker?.role === 'builder' && worker.state !== 'held' && worker.state !== 'integrated' && !this.disabled() && !this.workspace.closed();
  });
  readonly showBranch = linkedSignal({ source: () => this.current()?.task, computation: () => false });
  /** What the window was told since the plan was read. An agent it does not name has stopped. */
  private readonly doing = signal<ReadonlyMap<number, string> | null>(null);
  readonly live = computed<ReadonlyMap<number, LeadLive>>(() => {
    const doing = this.doing(), running = this.running();
    return new Map(this.detail()?.live.map(live => [live.session, { ...live,
      status: !running ? live.status : running.has(live.session) ? 'running' : live.status === 'running' ? 'done' : live.status,
      doing: doing ? doing.get(live.session) ?? null : live.doing }]));
  });
  readonly rows = computed(() => {
    const goal = this.goal(), live = this.live(), option = this.looking();
    return goal ? goal.workers.map(worker => workerRow(worker, goal, live.get(worker.session), option)) : [];
  });
  readonly problem = computed(() => this.goal() && this.detail()?.problem);
  readonly tab = linkedSignal<LeadGoal | null, LeadTab>({
    source: this.goal,
    computation: (goal, previous) => goal && goal.task === previous?.source?.task && (previous.value !== 'Question' || goal.question)
      ? previous.value : goal?.question ? 'Question' : goal?.proof ? 'Result' : 'Conversation',
  });
  /** The option that would be taken. The recommended one until somebody picks. */
  readonly pick = linkedSignal<string | undefined, number>({ source: () => this.goal()?.question?.id,
    computation: () => untracked(() => this.goal()?.question?.choice.recommend ?? 0) });
  /** The option under the pointer or the focus. */
  readonly preview = signal<LeadOption | null>(null);
  /** The option whose plan is shown instead of the real one. Beside a plan only, so not on the Desk. */
  readonly looking = computed<LeadOption | null>(() => {
    const choice = this.goal()?.question?.choice;
    if (!choice || !this.lead() || this.tab() !== 'Question') return null;
    return this.preview() ?? (this.pick() === choice.recommend ? null : choice.options[this.pick()] ?? null);
  });
  readonly asked = signal<ReadonlyMap<string, Asked>>(new Map());
  readonly answered = signal<Answered | null>(null);
  readonly lastChild = signal<number | null>(null);
  readonly extra = signal<LeadExtra | null>(null);
  readonly personal = computed(() => {
    const team = new Map<number, number>();
    for (const card of this.cards()) {
      team.set(card.task, card.session);
      for (const child of card.children) team.set(child.task, child.session);
    }
    // A promoted task can have older conversations. Keep their history reachable
    // without listing the assigned session a second time.
    return this.workspace.tasks().flatMap(task => {
      const owner = team.get(Number(task.id));
      if (!owner) return [task];
      const sessions = task.sessions.filter(s => Number(s.id) !== owner);
      return sessions.length || task.moreSessions || task.archive
        ? [{ ...task, sessions, canAddSession: false }] : [];
    });
  });
  readonly disabled = computed(() => this.starting() || this.busy() || this.workspace.offline() || !this.workspace.scopeId());
  private readonly drafts = new Map<string, string>();
  /** Plans read lately. A page opens with one of these and is brought up to date behind it. */
  private readonly plans = new Map<number, LeadDetail>();
  private listRequest = 0;
  private planRequest = 0;
  private before?: number;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private refreshCards = false;
  private refreshPlan = false;

  constructor() {
    effect(() => {
      const scope = this.workspace.scopeId();
      untracked(() => {
        this.listRequest++; this.planRequest++;
        this.cards.set([]); this.detail.set(null); this.drafts.clear(); this.plans.clear(); this.before = undefined; this.more.set(false);
        this.known.set(typeof this.api.workspaceLeads !== 'function');
        this.running.set(null); this.doing.set(null); this.asked.set(new Map()); this.answered.set(null);
        this.requests.set([]); this.moreRequests.set(false);
        this.error.set(''); this.notice.set(''); this.busy.set(false); this.phase.set(null); this.creating.set(false);
        if (scope && typeof this.api.workspaceLeads === 'function') void this.refresh();
      });
    });
    const destination = computed(() => this.current()?.task);
    effect(() => {
      const task = destination();
      untracked(() => {
        this.planRequest++;
        this.doing.set(null);
        this.detail.set(task ? this.plans.get(task) ?? null : null);
        if (task) void this.load(task);
      });
    });
    effect(() => {
      const selection = this.workspace.selected();
      this.workspace.activeProject();
      this.preview.set(null); this.extra.set(null); this.creating.set(false);
      if (selection) untracked(() => {
        if (this.more() && !this.current()) void this.refresh();
      });
    });
    this.workspace.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      this.follow(change);
      const card = this.current();
      this.refreshCards ||= change.reset || !!change.leads?.length ||
        change.sessions.some(s => s.status === 'attention' || this.requests().some(r => r.session === s.id)) ||
        change.gone.some(id => this.requests().some(r => r.session === id)) || change.tasks.some(task => this.cards().some(c => c.task === task.id));
      this.refreshPlan ||= !!card && (change.reset || !!change.leads?.includes(card.task) ||
        change.sessions.some(s => s.id === card.session || card.children.some(w => w.session === s.id)) ||
        !!change.git && this.lead() && !!this.goal()?.proof);
      if ((this.refreshCards || this.refreshPlan) && this.refreshTimer === undefined) {
        this.refreshTimer = setTimeout(() => {
          this.refreshTimer = undefined;
          const task = this.current()?.task;
          if (this.refreshCards) void this.refresh();
          if (this.refreshPlan && task) void this.load(task);
          this.refreshCards = this.refreshPlan = false;
        }, 80);
      }
    });
    this.destroy.onDestroy(() => clearTimeout(this.refreshTimer));
  }

  /** What does not need the plan to be read again. */
  private follow(change: WorkspaceChange): void {
    if (change.doing) this.doing.set(new Map(change.doing.map(row => [row.session, row.detail])));
    const before = this.running() ?? new Set<number>(), moved = change.sessions.filter(row => (row.status === 'running') !== before.has(row.id));
    if (moved.length || change.gone.some(id => before.has(id))) {
      const running = new Set(before);
      for (const row of moved) if (row.status === 'running') running.add(row.id); else running.delete(row.id);
      for (const id of change.gone) running.delete(id);
      this.running.set(running);
    }
    for (const asked of this.asked().values())
      if (asked.waiting && change.sessions.some(row => row.id === asked.session && row.status !== 'running' && row.status !== 'queued')) void this.readReply(asked);
  }

  atWork(session: number): boolean { return this.running()?.has(session) ?? false; }
  /** Agents at work for this goal, its lead included. */
  working(card: LeadCard): number {
    const running = this.running() ?? new Set<number>();
    return Number(running.has(card.session)) + card.children.filter(child => running.has(child.session)).length;
  }

  private valid(scope: string): boolean {
    return !this.destroy.destroyed && this.workspace.scopeId() === scope && !this.workspace.offline();
  }

  async refresh(older = false): Promise<void> {
    const scope = this.workspace.scopeId();
    if (!scope || !this.valid(scope) || typeof this.api.workspaceLeads !== 'function') return;
    const generation = ++this.listRequest;
    const focus = this.current()?.task ?? this.workspace.selected()?.taskId;
    const reply = await this.api.workspaceLeads(scope, older ? this.before : undefined, focus);
    if (!this.valid(scope) || generation !== this.listRequest) return;
    this.known.set(true);
    if (!reply.ok) { this.error.set(reply.error.message); return; }
    const items = reply.value.items;
    const cards = new Map<number, LeadCard>();
    if (older) for (const card of this.cards()) cards.set(card.task, card);
    for (const card of [...items, ...(reply.value.pinned ?? [])]) cards.set(card.task, card);
    this.before = items.at(-1)?.task;
    this.cards.set([...cards.values()]);
    this.more.set(reply.value.more);
    this.running.set(new Set(reply.value.running ?? []));
    this.requests.set(reply.value.requests ?? []);
    this.moreRequests.set(reply.value.moreRequests ?? false);
    const id = this.workspace.deskQuestion();
    if (id && !this.cards().some(c => c.question?.id === id)) {
      const next = this.questions()[0]?.question?.id ?? null;
      // Only somebody who was looking at it needs to hear why it changed.
      if (this.desk() && this.answered()?.question !== id)
        this.notice.set(next ? 'That question was resolved elsewhere. This is the next one.' : 'That question was resolved elsewhere.');
      this.workspace.deskQuestion.set(next);
    }
    this.readAhead();
  }

  /** The question after this one is read while this one is thought about, so answering goes straight on. */
  private readAhead(): void {
    if (!this.desk()) return;
    const queue = this.questions(), at = queue.findIndex(card => card.question?.id === this.workspace.deskQuestion());
    const next = queue[at + 1] ?? queue.find((_, index) => index !== at);
    if (next && this.plans.get(next.task)?.goal.revision !== next.revision) void this.readPlan(next.task);
  }

  private async readPlan(task: number): Promise<BackendResult<LeadDetail>> {
    const scope = this.workspace.scopeId() ?? '';
    const reply = await this.api.workspaceLead(scope, task);
    if (reply.ok && this.valid(scope)) {
      this.plans.delete(task);
      this.plans.set(task, reply.value);
      if (this.plans.size > KEPT_PLANS) this.plans.delete(this.plans.keys().next().value ?? 0);
    }
    return reply;
  }

  private async load(task: number): Promise<void> {
    const scope = this.workspace.scopeId();
    if (!scope || !this.valid(scope)) return;
    const generation = ++this.planRequest;
    this.loading.set(true);
    const reply = await this.readPlan(task);
    if (!this.valid(scope) || generation !== this.planRequest || this.current()?.task !== task) return;
    this.loading.set(false);
    if (!reply.ok) { this.error.set(reply.error.message); return; }
    if (reply.value.goal.revision < (this.goal()?.revision ?? 0)) return;
    this.doing.set(null);
    this.detail.set(reply.value);
    this.readAhead();
  }

  projectFor(card: LeadCard) { return this.workspace.projects().find(p => +p.id === card.project); }
  draft(key: string) { return this.drafts.get(key) ?? ''; }
  write(key: string, text: string) {
    if (!text) this.drafts.delete(key);
    else {
      this.drafts.set(key, text);
      if (this.drafts.size > 200) this.drafts.delete(this.drafts.keys().next().value ?? '');
    }
  }

  showDesk(question: string | null = this.workspace.deskQuestion()): void {
    this.preview.set(null);
    this.travel?.leave();
    this.workspace.showDesk(question && this.cards().some(c => c.question?.id === question) ? question : null);
    this.creating.set(false);
  }

  async open(target: LeadTarget): Promise<void> {
    const scope = this.workspace.scopeId();
    if (!scope) return;
    this.preview.set(null);
    this.travel?.leave();
    this.lastChild.set(this.worker()?.task ?? null);
    const project = this.project();
    const card = this.cards().find(c => c.task === target.task || c.children.some(w => w.task === target.task))
      ?? this.requests().find(c => c.task === target.task);
    if (project !== 'all' && card && card.project !== +project) await this.workspace.selectProject('all', { restoreSession: false });
    if (!this.valid(scope)) return;
    await this.workspace.openSession(scope, { taskId: target.task, sessionId: target.session, projectId: card?.project });
    if (this.valid(scope) && this.workspace.selected()?.sessionId === target.session) this.creating.set(false);
  }

  up(): boolean {
    if (this.extra()) this.extra.set(null);
    else if (this.creating()) this.creating.set(false);
    else if (this.desk() && this.workspace.deskQuestion()) this.showDesk(null);
    else if (this.worker() && this.current()) void this.open(this.current()!);
    else if (this.workspace.selected()) this.showDesk();
    else return false;
    return true;
  }

  async command(command: LeadCommand, target = this.goal()): Promise<LeadReceipt | null> {
    if (!target) return null;
    return this.change(target.task, target.revision, command);
  }

  private async change(task: number, revision: number, command: LeadCommand): Promise<LeadReceipt | null> {
    const scope = this.workspace.scopeId();
    if (this.busy() || !scope || !this.valid(scope)) return null;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    // One way back at a time: the latest change offers it.
    if (command.action !== 'tell') this.answered.set(null);
    const destination = this.workspace.deskQuestion();
    const reply = await this.api.workspaceChangeLead(scope, { task, revision, requestId: crypto.randomUUID(), command });
    if (!this.valid(scope)) return null;
    this.busy.set(false);
    if (!reply.ok) {
      this.error.set(reply.error.message);
      await this.refresh();
      if (task === this.current()?.task) await this.load(task);
      return null;
    }
    const answering = command.action === 'decide' || command.action === 'defer';
    if (answering && this.desk() && destination === command.question && this.workspace.deskQuestion() === destination) {
      const queue = this.questions(), at = queue.findIndex(c => c.task === task);
      this.showDesk((queue[at + 1] ?? queue.find(c => c.task !== task))?.question?.id ?? null);
    }
    await this.refresh();
    if (task === this.current()?.task) {
      this.extra.set(null);
      await this.load(task);
    }
    return reply.value;
  }

  /** Answer the open question. On the Desk the next one follows at once and the way back stays in reach. */
  async decide(answer: LeadAnswer): Promise<boolean> {
    const goal = this.goal(), question = goal?.question, desk = this.desk();
    if (!goal || !question) return false;
    const receipt = await this.command({ action: 'decide', question: question.id, answer }, goal);
    if (!receipt) return false;
    if (desk) this.answered.set({ task: goal.task, session: goal.session, question: question.id, title: goal.title, undo: answer.kind === 'option',
      chosen: answer.kind === 'option' ? question.choice.options[answer.index]?.title ?? 'Your choice' : answer.kind === 'custom' ? 'Your answer is with the lead' : 'Left to the lead' });
    return true;
  }

  /** Take back the last answer. The lead may have acted on it since, so the plan is read first. */
  async undoAnswer(): Promise<void> {
    const answered = this.answered(), desk = this.desk();
    if (!answered) return;
    const reply = await this.readPlan(answered.task);
    if (this.answered() !== answered) return;
    if (!reply.ok) { this.error.set(reply.error.message); return; }
    if (!reply.value.goal.canUndo) {
      this.answered.set(null);
      this.notice.set('Work based on that choice is already finished. Tell the lead what to change instead.');
      return;
    }
    const receipt = await this.change(answered.task, reply.value.goal.revision, { action: 'undo' });
    if (receipt && desk && this.desk()) this.showDesk(answered.question);
  }

  /** Ask about the open question without choosing. The reply is shown where it was asked. */
  async ask(text: string): Promise<boolean> {
    const goal = this.goal(), question = goal?.question;
    if (!goal || !question || !text.trim()) return false;
    const receipt = await this.command({ action: 'tell', mode: 'auto', question: question.id, text }, goal);
    if (!receipt) return false;
    this.keep({ task: goal.task, session: goal.session, question: question.id, text, reply: '', waiting: true });
    return true;
  }
  dismissAsked(question: string): void { this.asked.update(all => new Map([...all].filter(([id]) => id !== question))); }
  private keep(asked: Asked): void { this.asked.update(all => new Map([...all, [asked.question, asked] as const].slice(-20))); }

  private async readReply(asked: Asked): Promise<void> {
    const scope = this.workspace.scopeId();
    if (!scope) return;
    const page = await this.api.sessionChatRead(scope, { taskId: asked.task, sessionId: asked.session, requestId: crypto.randomUUID() });
    if (!this.valid(scope) || !page.ok || this.asked().get(asked.question) !== asked) return;
    const reply = replyTo(page.value, asked.text);
    // Its turn may have ended before this message was read. The next one answers it.
    if (reply) this.keep({ ...asked, reply, waiting: false });
  }

  async promote(brief: string, limits: LeadLimits) {
    const selection = this.workspace.selected();
    if (selection) await this.change(selection.taskId, 0, { action: 'start', session: selection.sessionId, brief, limits });
  }

  async repositories(project: number): Promise<readonly WorkspaceRepository[]> {
    const scope = this.workspace.scopeId();
    if (!scope) return [];
    const result = await this.api.workspaceProject(scope, project);
    if (!this.valid(scope)) return [];
    if (!result.ok) { this.error.set(result.error.message); return []; }
    return result.value.repositories.items;
  }

  /** Task setup can finish before the create response. Subscribe before checking the row. */
  private async ready(scope: string, task: WorkspaceTask): Promise<WorkspaceTask> {
    if (task.state !== 'preparing') return task;
    const settled = signal<WorkspaceTask | null>(null);
    const sub = this.workspace.taskChanges.subscribe(row => { if (row.id === task.id && row.state !== 'preparing') settled.set(row); });
    try {
      const result = await this.api.workspaceTask(scope, task.id);
      if (!result.ok) throw new Error(result.error.message);
      if (result.value.state !== 'preparing') return result.value;
      return settled() ?? await firstValueFrom(this.workspace.taskChanges.pipe(filter(row => row.id === task.id && row.state !== 'preparing'),
        timeout(90000), takeUntilDestroyed(this.destroy)));
    } finally { sub.unsubscribe(); }
  }

  async start(repo: number, brief: string, goal: boolean, limits: LeadLimits): Promise<boolean> {
    const scope = this.workspace.scopeId();
    if (!scope || this.disabled() || !brief.trim()) return false;
    this.phase.set('branch'); this.busy.set(true); this.error.set('');
    const original = this.workspace.selected();
    try {
      const name = Array.from(brief.trim().split(/\r?\n/)[0] ?? '').slice(0, 76).join('');
      const created = await this.api.workspaceCreateTask(scope, { repoId: repo, name, requestId: crypto.randomUUID(), mode: 'new' });
      if (!this.valid(scope)) return false;
      if (!created.ok) throw new Error(created.error.message);
      this.phase.set('workspace');
      const task = await this.ready(scope, created.value);
      if (!this.valid(scope)) return false;
      if (task.state !== 'ready') throw new Error('Review setup on ' + task.name + '. No message was sent.');
      const list = await this.api.workspaceSessions(scope, { taskId: task.id, view: 'roots', limit: 1 });
      if (!this.valid(scope)) return false;
      const session = list.ok ? list.value.items[0]?.id : undefined;
      if (!session) throw new Error('Open the new task to check its session. No message was sent.');
      this.phase.set('brief');
      if (goal) {
        this.busy.set(false);
        const receipt = await this.change(task.id, 0, { action: 'start', session, brief, limits });
        if (!receipt) return false;
      } else {
        const sent: BackendResult<unknown> = await this.api.sessionChatCommand(scope, { taskId: task.id, sessionId: session,
          action: { type: 'send', text: brief, queue: false }, deliveryId: crypto.randomUUID() });
        if (!sent.ok) throw new Error(sent.error.message);
      }
      if (this.valid(scope) && this.creating() && this.workspace.selected() === original) await this.open({ task: task.id, session });
      return true;
    } catch (error) {
      if (this.valid(scope)) this.error.set(error instanceof Error ? error.message : 'Check the task before trying again.');
      return false;
    } finally { if (this.workspace.scopeId() === scope) { this.busy.set(false); this.phase.set(null); } }
  }
}
