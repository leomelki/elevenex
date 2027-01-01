import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, filter, firstValueFrom, timeout } from 'rxjs';
import type { BackendResult, DeskRequest, LeadAnswer, LeadCard, LeadCommand, LeadDetail, LeadGoal, LeadLimits, LeadLive, LeadOption, LeadReceipt, LeadTarget, LeadTalk, ClosedGoal, WorkspaceChange, WorkspaceRepository, WorkspaceTask } from '@elevenex/shared';
import { BACKEND_API } from '../backend/backend-client.service';
import { projectFace } from '../projects';
import type { ProjectMark } from '../tasks';
import { WorkspaceStore } from '../workspace/workspace.store';
import { cardView, goalView, unread, type GoalSummary } from './goal-view';
import { LeadTravel } from './lead-travel';
import { aboutQuestion, aboutResult, workerRow } from './lead-view';

export const initialLimits: LeadLimits = { parallel: null, assignments: null, integrate: true, builder: null, investigator: null, verifier: null };
const currentLimits = {
  optional: true, parallel: 64, assignments: 10000, defaults: initialLimits,
  guidance: 'Use whole numbers from 1 to 64 agents and 1 to 10,000 assignments, or leave blank.',
} as const;
// Connect can share an older desktop. Show the defaults its own form used.
const legacyLimits = {
  optional: false, parallel: 12, assignments: 200, defaults: { ...initialLimits, parallel: 3, assignments: 24 },
  guidance: 'This machine requires 1–12 agents and 1–200 assignments.',
} as const;

export function rankQuestions(cards: readonly LeadCard[]): LeadCard[] {
  return cards.filter(card => card.question && !card.paused && !card.question.deferred).sort((a, b) => {
    const x = a.question!, y = b.question!;
    return Number(y.urgent) - Number(x.urgent) || y.blocked - x.blocked || x.created - y.created || a.task - b.task;
  });
}

export type LeadTab = 'Question' | 'Result' | 'Conversation';
export type LeadExtra = 'limits' | 'promote';

/** An answer given on the Desk. The next question is already in front of the person. */
export interface Answered extends LeadTarget { readonly question: string; readonly title: string; readonly chosen: string; readonly undo: boolean }
/** Where a new piece of work is on its way to an agent. */
export type StartPhase = 'branch' | 'workspace' | 'brief';

const KEPT_PLANS = 8;
const KEPT_OLDER = 64;

/** One machine, one visible plan. Never infer ownership from task names or the current page. */
@Injectable()
export class LeadStore {
  readonly workspace = inject(WorkspaceStore);
  private readonly api = inject(BACKEND_API);
  private readonly destroy = inject(DestroyRef);
  readonly cards = signal<readonly LeadCard[]>([]);
  readonly more = signal(false);
  readonly paging = signal(false);
  readonly older = signal<readonly number[]>([]);
  private first = new Set<number>();
  /** The first answer arrived, whatever it was. Until then nobody can tell whose a task is. */
  readonly known = signal(false);
  /** Conversations at work, of every lead. Follows the workspace after the first read. */
  private readonly running = signal<ReadonlySet<number> | null>(null);
  readonly requests = signal<readonly DeskRequest[]>([]);
  readonly moreRequests = signal(false);
  readonly concerns = computed(() => this.cards().filter(card => {
    if (card.question?.deferred || this.requests().some(r => r.session === card.session)) return false;
    const phase = this.summary(card).phase;
    return phase === 'stopped' || phase === 'failed' || phase === 'stale' || phase === 'closing';
  }));
  readonly count = computed(() => this.questions().length + this.requests().length + this.concerns().length);
  readonly closed = signal<readonly ClosedGoal[]>([]);
  private readonly changing = signal<ReadonlySet<number>>(new Set());
  readonly busy = computed(() => this.pending(this.current()?.task ?? this.workspace.selected()?.taskId ?? 0));
  pending(task: number): boolean { return this.changing().has(task); }
  readonly replies = computed(() => this.cards().flatMap(card => (card.talks ?? []).map(talk => ({ card, talk })))
    .sort((a, b) => Number(unread(b.talk)) - Number(unread(a.talk)) || b.talk.at - a.talk.at));
  readonly unread = computed(() => this.replies().reduce((sum, { talk }) => sum + (unread(talk) ? talk.unread || 1 : 0), 0));
  private readonly starts = signal<Readonly<Record<number, number>>>({});
  readonly started = computed(() => ({ ...this.detail()?.started, ...this.starts() }));
  private since(card: LeadCard): number {
    const starts = this.started();
    const times = [card.session, ...card.children.map(c => c.session)].flatMap(id => this.atWork(id) && starts[id] ? [starts[id]!] : []);
    return times.length ? Math.min(...times) : 0;
  }
  readonly summaries = computed(() => new Map(this.cards().map(card => [card.task, cardView(card, this.working(card) > 0, this.since(card))])));
  readonly readyCount = computed(() => this.cards().filter(c => this.summary(c).phase === 'ready').length);
  summary(card: LeadCard): GoalSummary { return this.summaries().get(card.task) ?? cardView(card, false, 0); }
  readonly phase = signal<StartPhase | null>(null);
  /** Plain keys that no field, menu or dialog took. Whoever uses one prevents its default. */
  readonly keys = new Subject<KeyboardEvent>();
  private readonly travel = inject(LeadTravel, { optional: true });
  readonly loading = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly creating = signal(false);
  private startOffered = false;
  /** Somebody who has nothing here yet starts with writing. Once, so that Escape still leads to the Desk. */
  offerStart(): void {
    if (this.startOffered) return;
    this.startOffered = true;
    this.creating.set(true);
  }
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
  readonly view = computed(() => {
    const card = this.current();
    const stopped = card?.stopped || this.live().get(card?.session ?? 0)?.status === 'failed';
    return goalView(this.goal(), !!card && !!this.working(card), card ? this.since(card) : 0, this.workspace.shownGit()?.summary, stopped);
  });
  readonly remote = computed(() => this.goal() ? this.detail()?.remote ?? null : null);
  /** Where each repository of this goal can be pushed. Empty for a goal of an older engine, which has only `remote`. */
  readonly remotes = computed<ReadonlyMap<number, string | null>>(() => {
    const goal = this.goal(), known = this.detail()?.remotes;
    return new Map(goal?.repos?.map((row, index) =>
      [row.repo, known?.find(other => other.repo === row.repo)?.remote ?? (index ? null : this.remote())]));
  });
  readonly canPush = computed(() => !!this.remote() || [...this.remotes().values()].some(Boolean));
  /** The lead has said what should come out of it. Before that its page is a conversation and nothing else. */
  readonly planned = computed(() => !!this.goal()?.criteria.length);
  /** Newer engines let the lead choose an agent for each task. They name the repositories of every goal as well, which is how to tell. */
  readonly choosesAgents = computed(() => !!this.goal()?.repos || !this.cards().length || this.cards().some(card => card.repoNames));
  /** Nothing on this machine was given to a lead, so the Desk has nothing to show. */
  readonly blank = computed(() => this.known() && !this.error() && !this.cards().length && !this.requests().length && !this.closed().length && !this.more());
  // Only an identity change should reset an unfinished interaction. Each
  // roster refresh supplies new objects, including for the same goal.
  private readonly currentTask = computed(() => this.current()?.task);
  readonly about = linkedSignal<number | undefined, string | null>({ source: this.currentTask, computation: () => null });
  private readonly sending = signal<ReadonlyMap<number, LeadTalk>>(new Map());
  readonly talk = computed(() => {
    const goal = this.goal();
    return goal ? this.sending().get(goal.task) ?? this.detail()?.talks?.[0] ?? null : null;
  });
  /** The full result lies over the conversation. Its composer stays. */
  readonly composerOnly = computed(() => this.lead() && this.planned() && this.tab() === 'Result');
  readonly context = computed(() => {
    const goal = this.goal();
    if (!goal || !this.lead()) return '';
    if (this.about()) return 'About the check “' + this.about() + '”';
    if (this.tab() === 'Question' && goal.question) return aboutQuestion(goal.question.choice.title);
    if (this.composerOnly() && goal.proof && !goal.proof.stale) return aboutResult(goal.proof?.candidate ?? goal.candidate);
    return '';
  });
  readonly worker = computed(() => this.goal()?.workers.find(w => w.task === this.workspace.selected()?.taskId));
  readonly assigned = computed(() => this.worker()?.session ?? this.current()?.session);
  /** Why nothing can be sent here now, in the words of the person who wants to. */
  readonly reserved = computed(() => {
    if (!this.current()) return '';
    const goal = this.goal(), worker = this.worker();
    if (!goal) return 'Reading the plan';
    if (goal.closed) return 'Reopen this goal to continue';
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
  readonly showBranch = linkedSignal({ source: this.currentTask, computation: () => false });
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
  private readonly tabs = new Map<number, { tab: LeadTab; question?: string }>();
  /** What the page of a goal shows: its conversation, that with the open question unfolded, or the full result over it. */
  showTab(tab: LeadTab): void {
    const card = this.current();
    if (!card) return;
    // Kept for later, a result that does not exist yet would open by itself once it does.
    if (tab === 'Result' && !this.planned() && !card.checks?.length) tab = 'Conversation';
    this.tabs.delete(card.task);
    this.tabs.set(card.task, { tab, question: card.question?.id });
    if (this.tabs.size > 64) this.tabs.delete(this.tabs.keys().next().value!);
    this.preview.set(null);
    this.about.set(null);
    this.tab.set(tab);
  }
  readonly tab = linkedSignal<{ scope: string | null; goal: LeadGoal | null }, LeadTab>({
    source: () => ({ scope: this.workspace.scopeId(), goal: this.goal() }),
    computation: ({ scope, goal }, previous) => {
      if (!goal) return 'Conversation';
      const asks = goal.question && !goal.question.deferred ? 'Question' : 'Conversation', before = previous?.source.goal;
      if (scope === previous?.source.scope && goal.task === before?.task) {
        // A question that arrives unfolds and one that is put off folds, unless somebody is reading the result.
        const was = before.question, now = goal.question;
        if (previous!.value === 'Result' || now && was?.id === now.id && was.deferred === now.deferred) return previous!.value;
        return asks;
      }
      const saved = this.tabs.get(goal.task);
      if (saved && saved.question === goal.question?.id && (saved.tab !== 'Question' || goal.question)) return saved.tab;
      return asks;
    },
  });
  /** The option that would be taken. The recommended one until somebody picks. */
  private readonly questionId = computed(() => this.goal()?.question?.id);
  readonly pick = linkedSignal<string | undefined, number>({ source: this.questionId,
    computation: () => untracked(() => this.goal()?.question?.choice.recommend ?? 0) });
  /** The option under the pointer or the focus. */
  readonly preview = linkedSignal({ source: this.questionId, computation: (): LeadOption | null => null });
  /** The option whose plan is shown instead of the real one. Beside a plan only, so not on the Desk. */
  readonly looking = computed<LeadOption | null>(() => {
    const choice = this.goal()?.question?.choice;
    if (!choice || !this.lead() || this.tab() !== 'Question') return null;
    return this.preview() ?? (this.pick() === choice.recommend ? null : choice.options[this.pick()] ?? null);
  });
  readonly answered = signal<Answered | null>(null);
  readonly lastChild = signal<number | null>(null);
  readonly extra = signal<LeadExtra | null>(null);
  /** The tasks that hold the branches of a goal in its other repositories. A card does not name them, its plan does. */
  private readonly branchTasks = signal<ReadonlySet<number>>(new Set());
  readonly personal = computed(() => {
    const team = new Map<number, number>(), branches = this.branchTasks();
    for (const card of this.cards()) {
      team.set(card.task, card.session);
      for (const child of card.children) team.set(child.task, child.session);
    }
    // A promoted task can have older conversations. Keep their history reachable
    // without listing the assigned session a second time.
    return this.workspace.tasks().filter(task => !branches.has(Number(task.id))).flatMap(task => {
      const owner = team.get(Number(task.id));
      if (!owner) return [task];
      const sessions = task.sessions.filter(s => Number(s.id) !== owner);
      return sessions.length || task.moreSessions || task.archive
        ? [{ ...task, sessions, canAddSession: false }] : [];
    });
  });
  readonly disabled = computed(() => this.busy() || this.workspace.offline() || !this.workspace.scopeId());
  private readonly drafts = new Map<string, string>();
  /** Plans read lately. A page opens with one of these and is brought up to date behind it. */
  private readonly plans = new Map<number, LeadDetail>();
  private readonly reading = new Map<number, Promise<BackendResult<LeadDetail>>>();
  private listing?: Promise<void>;
  private readonly optionalLeadLimits = signal<boolean | undefined>(undefined);
  readonly limitRules = computed(() => this.optionalLeadLimits() === false ? legacyLimits : currentLimits);
  private listRequest = 0;
  private planRequest = 0;
  private before?: number;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private refreshCards = false;
  private refreshAfterPage = false;
  private refreshPlan = false;

  constructor() {
    effect(() => {
      const scope = this.workspace.scopeId();
      untracked(() => {
        this.listRequest++; this.planRequest++; this.listing = undefined; this.reading.clear();
        this.optionalLeadLimits.set(undefined);
        clearTimeout(this.refreshTimer); this.refreshTimer = undefined;
        this.refreshCards = this.refreshPlan = this.refreshAfterPage = false; this.tabs.clear(); this.loading.set(false);
        this.cards.set([]); this.detail.set(null); this.drafts.clear(); this.plans.clear(); this.before = undefined; this.first.clear(); this.older.set([]); this.paging.set(false); this.more.set(false);
        this.known.set(typeof this.api.workspaceLeads !== 'function');
        this.running.set(null); this.starts.set({}); this.doing.set(null); this.sending.set(new Map()); this.answered.set(null); this.closed.set([]);
        this.branchTasks.set(new Set()); this.startOffered = false;
        this.lastChild.set(null); this.extra.set(null); this.preview.set(null); this.about.set(null); this.showBranch.set(false);
        this.requests.set([]); this.moreRequests.set(false);
        this.error.set(''); this.notice.set(''); this.changing.set(new Set()); this.phase.set(null); this.creating.set(false);
        if (scope && typeof this.api.workspaceLeads === 'function') void this.refresh();
      });
    });
    effect(() => {
      const task = this.currentTask();
      untracked(() => {
        this.planRequest++;
        this.doing.set(null); this.loading.set(false);
        this.detail.set(task ? this.plans.get(task) ?? null : null);
        if (task) void this.load(task, false);
      });
    });
    effect(() => {
      const selection = this.workspace.selected();
      this.workspace.activeProject();
      this.notice.set('');
      this.preview.set(null); this.extra.set(null); this.creating.set(false);
      if (selection) untracked(() => {
        if (this.more() && !this.current()) void this.refresh();
      });
    });
    let project = this.project();
    effect(() => {
      const current = this.project();
      if (project === current) return;
      project = current;
      untracked(() => {
        if (this.more() || this.older().length) void this.latest();
      });
    });
    this.workspace.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      this.follow(change);
      const card = this.current(), previousGit = this.workspace.shownGit()?.summary;
      const localChange = change.git && change.git.taskId === card?.task &&
        (change.git.taskId !== previousGit?.taskId || change.git.changesRevision !== previousGit.changesRevision);
      this.refreshCards ||= change.reset || !!change.projects || !!change.leads?.length ||
        change.sessions.some(s => s.status === 'attention' || s.status === 'failed' || this.requests().some(r => r.session === s.id) ||
          this.cards().some(c => c.stopped && c.session === s.id) ||
          this.replies().some(r => r.card.session === s.id && !unread(r.talk))) ||
        change.gone.some(id => this.requests().some(r => r.session === id)) || change.tasks.some(task => this.cards().some(c => c.task === task.id));
      this.refreshPlan ||= !!card && (change.reset || !!change.leads?.includes(card.task) ||
        change.sessions.some(s => s.id === card.session || card.children.some(w => w.session === s.id)) ||
        !!localChange && this.lead() && !!this.goal()?.proof);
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
      const starts = { ...this.starts() };
      for (const id of running) starts[id] ??= Date.now();
      for (const id of Object.keys(starts)) if (!running.has(+id)) delete starts[+id];
      this.starts.set(starts);
      this.running.set(running);
    }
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
    if (older && (this.paging() || !this.before)) return;
    // Transport shares identical GETs. An invalidation received during a slow
    // read needs one *subsequent* snapshot, however many agents reported.
    if (!older && this.listing) {
      await this.listing;
      if (!this.valid(scope)) return;
      if (this.listing) return this.listing;
    }
    if (this.paging()) { this.refreshAfterPage = true; return; }
    if (older) {
      this.refreshAfterPage ||= !!this.listing;
      return this.loadPage(scope, true);
    }
    const reading = this.loadPage(scope, false);
    this.listing = reading;
    try { await reading; }
    finally { if (this.listing === reading) this.listing = undefined; }
  }

  private async loadPage(scope: string, older: boolean): Promise<void> {
    this.paging.set(older);
    const generation = ++this.listRequest;
    const focus = this.current()?.task ?? this.workspace.selected()?.taskId;
    const project = this.project(), keep = this.older();
    const reply = await this.api.workspaceLeads(scope, older ? this.before : undefined, focus,
      { project: project === 'all' ? undefined : Number(project), keep: older ? undefined : keep });
    if (generation !== this.listRequest) return;
    this.paging.set(false);
    if (!this.valid(scope)) return;
    this.known.set(true);
    if (!reply.ok) {
      this.error.set(reply.error.message);
      if (older && this.refreshAfterPage) { this.refreshAfterPage = false; void this.refresh(); }
      return;
    }
    this.optionalLeadLimits.set(reply.value.optionalLeadLimits ?? true);
    const items = reply.value.items;
    const cards = new Map<number, LeadCard>();
    if (older) {
      // Retain two older pages alongside the newest and priority rows. The
      // next live refresh asks for those exact IDs, including any closures.
      const window = [...keep, ...items.map(c => c.task)].slice(-KEPT_OLDER);
      this.older.set(window);
      for (const card of this.cards()) if (this.first.has(card.task) || window.includes(card.task)) cards.set(card.task, card);
    } else {
      this.first = new Set([...items, ...(reply.value.pinned ?? [])].map(c => c.task).filter(id => !keep.includes(id)));
    }
    for (const card of [...items, ...(reply.value.pinned ?? [])]) cards.set(card.task, card);
    if (older || !keep.length) {
      this.before = items.at(-1)?.task;
      this.more.set(reply.value.more);
    }
    this.cards.set([...cards.values()]);
    const running = new Set(reply.value.running ?? []);
    const previous = this.starts();
    this.starts.set(Object.fromEntries([...running].map(id => [id, reply.value.started?.[id] ?? previous[id] ?? Date.now()])));
    this.running.set(running);
    if (!older) this.closed.set(reply.value.closed ?? []);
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
    if (older && this.refreshAfterPage) { this.refreshAfterPage = false; void this.refresh(); }
  }

  async retry(): Promise<void> {
    this.error.set('');
    await this.refresh();
    const card = this.current();
    if (card) await this.load(card.task);
  }

  async latest(): Promise<void> {
    this.listRequest++;
    this.older.set([]); this.paging.set(false); this.refreshAfterPage = false;
    await this.refresh();
  }

  /** The question after this one is read while this one is thought about, so answering goes straight on. */
  private readAhead(): void {
    if (!this.desk()) return;
    const queue = this.questions(), at = queue.findIndex(card => card.question?.id === this.workspace.deskQuestion());
    const next = queue[at + 1] ?? queue.find((_, index) => index !== at);
    if (next && this.plans.get(next.task)?.goal.revision !== next.revision) void this.readPlan(next.task);
  }

  async readPlan(task: number, fresh = false): Promise<BackendResult<LeadDetail>> {
    const scope = this.workspace.scopeId() ?? '';
    const pending = this.reading.get(task);
    if (pending) {
      const previous = await pending;
      if (!this.valid(scope)) return previous;
      // Selecting a prefetched question can race a newer card. The old
      // answer is usable only if the question has not changed meanwhile.
      if (!fresh && (!previous.ok || previous.value.goal.revision >= (this.cards().find(c => c.task === task)?.revision ?? 0)))
        return previous;
      const next = this.reading.get(task);
      if (next) return next;
    }
    const read = this.api.workspaceLead(scope, task);
    this.reading.set(task, read);
    let reply: BackendResult<LeadDetail>;
    try { reply = await read; }
    finally { if (this.reading.get(task) === read) this.reading.delete(task); }
    const others = reply.ok && this.valid(scope) ? reply.value.goal.repos?.slice(1).filter(row => !this.branchTasks().has(row.task)) : undefined;
    if (others?.length) this.branchTasks.update(tasks => new Set([...tasks, ...others.map(row => row.task)].slice(-400)));
    if (reply.ok && this.valid(scope) && (this.plans.get(task)?.goal.revision ?? 0) <= reply.value.goal.revision) {
      this.plans.delete(task);
      this.plans.set(task, reply.value);
      if (this.plans.size > KEPT_PLANS) this.plans.delete(this.plans.keys().next().value ?? 0);
    }
    return reply;
  }

  private async load(task: number, fresh = true): Promise<void> {
    const scope = this.workspace.scopeId();
    if (!scope || !this.valid(scope)) return;
    const generation = this.planRequest;
    this.loading.set(true);
    const reply = await this.readPlan(task, fresh);
    if (!this.valid(scope) || generation !== this.planRequest || this.current()?.task !== task) return;
    this.loading.set(false);
    if (!reply.ok) { this.error.set(reply.error.message); return; }
    if (reply.value.goal.revision < (this.goal()?.revision ?? 0)) return;
    this.doing.set(null);
    this.detail.set(reply.value);
    this.readAhead();
  }

  private readonly projects = computed(() => {
    const marks = new Map<number, ProjectMark>(this.workspace.projects().map(p => [+p.id, p]));
    for (const card of this.cards()) {
      if (card.projectName && !marks.has(card.project)) marks.set(card.project, projectFace({ name: card.projectName }));
    }
    return marks;
  });
  projectFor(card: LeadCard) { return this.projects().get(card.project); }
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

  async open(target: LeadTarget, tab?: LeadTab): Promise<void> {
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
    if (this.valid(scope) && this.workspace.selected()?.sessionId === target.session) {
      this.creating.set(false);
      if (tab && this.current()?.session === target.session) this.showTab(tab);
    }
  }

  up(): boolean {
    if (this.extra()) this.extra.set(null);
    else if (this.creating()) this.creating.set(false);
    else if (this.desk() && this.workspace.deskQuestion()) this.showDesk(null);
    else if (this.composerOnly()) this.showTab('Conversation');
    else if (this.worker() && this.current()) void this.open(this.current()!);
    else if (this.workspace.selected()) this.showDesk();
    else return false;
    return true;
  }

  async command(command: LeadCommand, target = this.goal()): Promise<LeadReceipt | null> {
    if (!target) return null;
    return this.change(target.task, target.revision, command);
  }

  validLimits({ parallel, assignments }: LeadLimits): boolean {
    const rules = this.limitRules();
    return (parallel === null ? rules.optional : Number.isInteger(parallel) && parallel >= 1 && parallel <= rules.parallel) &&
      (assignments === null ? rules.optional : Number.isInteger(assignments) && assignments >= 1 && assignments <= rules.assignments);
  }

  // The form can open before the first Desk page arrives. Check before creating a branch.
  private async acceptsLimits(scope: string, limits: LeadLimits): Promise<boolean> {
    if (this.optionalLeadLimits() === undefined) await (this.listing ?? this.refresh());
    if (!this.valid(scope) || this.optionalLeadLimits() === undefined) return false;
    if (this.validLimits(limits)) return true;
    this.error.set(this.limitRules().guidance);
    return false;
  }

  private async change(task: number, revision: number, command: LeadCommand): Promise<LeadReceipt | null> {
    const scope = this.workspace.scopeId();
    if (this.pending(task) || !scope || !this.valid(scope)) return null;
    this.changing.update(tasks => new Set(tasks).add(task));
    this.error.set(''); this.notice.set('');
    // One way back at a time: the latest change offers it.
    if (command.action !== 'tell' && command.action !== 'read') this.answered.set(null);
    const destination = this.workspace.deskQuestion();
    try {
      if ((command.action === 'start' || command.action === 'limits') && !await this.acceptsLimits(scope, command.limits)) return null;
      if (!this.valid(scope)) return null;
      const reply = await this.api.workspaceChangeLead(scope, { task, revision, requestId: crypto.randomUUID(), command });
      if (!this.valid(scope)) return null;
      if (!reply.ok) {
        this.error.set(reply.error.message);
        await this.refresh();
        if (task === this.current()?.task) await this.load(task);
        return null;
      }
      if (command.action === 'close' && this.workspace.selected()?.taskId === task) this.showDesk(null);
      const answering = command.action === 'decide' || command.action === 'defer';
      if (answering && this.desk() && destination === command.question && this.workspace.deskQuestion() === destination) {
        const queue = this.questions(), at = queue.findIndex(c => c.task === task);
        this.showDesk((queue[at + 1] ?? queue.find(c => c.task !== task))?.question?.id ?? null);
      }
      await this.refresh();
      if (!this.valid(scope)) return null;
      if (task === this.current()?.task) {
        if (command.action === 'start') this.extra.set(null);
        await this.load(task);
      }
      return this.valid(scope) ? reply.value : null;
    } finally {
      if (this.workspace.scopeId() === scope) this.changing.update(tasks => {
        const next = new Set(tasks);
        next.delete(task);
        return next;
      });
    }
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
    const reply = await this.readPlan(answered.task, true);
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

  /** Ask without making a decision. A delivery ID identifies the answer,
   * even when a question was repeated or a different window sent it. */
  async ask(text: string): Promise<boolean> {
    const goal = this.goal();
    return !!goal?.question && this.tell(goal, text, { question: goal.question.id });
  }

  async tell(target: LeadCard | LeadGoal, text: string, context: { question?: string; candidate?: string; replyTo?: string } = {}): Promise<boolean> {
    const { task, revision } = target, scope = this.workspace.scopeId();
    if (!text.trim() || !scope || target.paused || this.pending(task)) return false;
    const pending: LeadTalk = { id: crypto.randomUUID(), text, reply: '', state: 'waiting', tasks: [], at: Date.now() };
    this.sending.update(map => new Map(map).set(task, pending));
    try {
      return !!await this.change(task, revision, { action: 'tell', mode: 'auto', text, ...context });
    } finally {
      if (this.workspace.scopeId() === scope && this.sending().get(task) === pending)
        this.sending.update(map => { const next = new Map(map); next.delete(task); return next; });
    }
  }

  async read(target: LeadCard | LeadGoal, talk: LeadTalk): Promise<boolean> {
    return unread(talk) && !!await this.change(target.task, target.revision, { action: 'read', prompt: talk.id });
  }

  async openConversation(target: LeadCard | LeadGoal, talk: LeadTalk): Promise<void> {
    await this.open(target);
    if (this.workspace.selected()?.sessionId !== target.session) return;
    this.showTab('Conversation');
    if (unread(talk)) await this.read(target, talk);
  }

  async reopen(goal: ClosedGoal): Promise<void> {
    if (await this.change(goal.task, goal.revision, { action: 'reopen' })) this.notice.set(goal.published ? 'Reopened locally. The push is unchanged.' : 'Goal and tasks reopened.');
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
    if (!scope || this.phase() || this.disabled() || !brief.trim()) return false;
    this.phase.set('branch'); this.error.set('');
    const original = this.workspace.selected();
    try {
      if (goal && !await this.acceptsLimits(scope, limits)) return false;
      if (!this.valid(scope)) return false;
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
    } finally { if (this.workspace.scopeId() === scope) { this.phase.set(null); } }
  }
}
