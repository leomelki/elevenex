import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter, firstValueFrom, timeout } from 'rxjs';
import type { BackendResult, DeskRequest, LeadCard, LeadCommand, LeadDetail, LeadGoal, LeadLimits, LeadOption, LeadReceipt, LeadTarget, LeadWorker, WorkspaceRepository, WorkspaceTask } from '@elevenex/shared';
import { BACKEND_API } from '../backend/backend-client.service';
import { WorkspaceStore } from '../workspace/workspace.store';

export const initialLimits: LeadLimits = { parallel: 3, assignments: 24, integrate: true, builder: null, investigator: null, verifier: null };

export function rankQuestions(cards: readonly LeadCard[]): LeadCard[] {
  return cards.filter(card => card.question && !card.paused && !card.question.deferred).sort((a, b) => {
    const x = a.question!, y = b.question!;
    return Number(y.urgent) - Number(x.urgent) || y.blocked - x.blocked || x.created - y.created || a.task - b.task;
  });
}

export function finished(worker: LeadWorker): boolean {
  return worker.state === 'integrated' || worker.state === 'checked' || worker.state === 'returned' && worker.role === 'investigator';
}

export type LeadTab = 'Question' | 'Result' | 'Conversation';

/** One machine, one visible plan. Never infer ownership from task names or the current page. */
@Injectable()
export class LeadStore {
  readonly workspace = inject(WorkspaceStore);
  private readonly api = inject(BACKEND_API);
  private readonly destroy = inject(DestroyRef);
  readonly cards = signal<readonly LeadCard[]>([]);
  readonly more = signal(false);
  readonly requests = signal<readonly DeskRequest[]>([]);
  readonly moreRequests = signal(false);
  readonly count = computed(() => this.questions().length + this.requests().length);
  readonly busy = signal(false);
  private readonly starting = signal(false);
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
    if (this.tab() === 'Question' && goal.question) return 'About decision ' + goal.question.id + ' (no choice made)';
    if (this.tab() === 'Result') return 'Feedback on candidate ' + (goal.proof?.candidate ?? goal.candidate);
    return '';
  });
  readonly worker = computed(() => this.goal()?.workers.find(w => w.task === this.workspace.selected()?.taskId));
  readonly assigned = computed(() => this.worker()?.session ?? this.current()?.session);
  readonly reserved = computed(() => {
    if (!this.current()) return false;
    const goal = this.goal(), worker = this.worker();
    return !goal || goal.paused || this.workspace.selected()?.sessionId !== this.assigned() || (!!worker && worker.state !== 'assigned');
  });
  readonly showBranch = linkedSignal({ source: () => this.current()?.task, computation: () => false });
  readonly live = computed(() => new Map(this.detail()?.live.map(l => [l.session, l])));
  readonly problem = computed(() => this.goal() && this.detail()?.problem);
  readonly tab = linkedSignal<LeadGoal | null, LeadTab>({
    source: this.goal,
    computation: (goal, previous) => goal && goal.task === previous?.source?.task && (previous.value !== 'Question' || goal.question)
      ? previous.value : goal?.question ? 'Question' : goal?.proof ? 'Result' : 'Conversation',
  });
  readonly preview = signal<LeadOption | null>(null);
  readonly lastChild = signal<number | null>(null);
  readonly extra = signal<'limits' | 'subtask' | 'promote' | null>(null);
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
        this.cards.set([]); this.detail.set(null); this.drafts.clear(); this.before = undefined; this.more.set(false);
        this.requests.set([]); this.moreRequests.set(false);
        this.error.set(''); this.notice.set(''); this.busy.set(false); this.starting.set(false); this.creating.set(false);
        if (scope && typeof this.api.workspaceLeads === 'function') void this.refresh();
      });
    });
    const destination = computed(() => this.current()?.task);
    effect(() => {
      const task = destination();
      untracked(() => {
        this.planRequest++;
        if (task) void this.load(task);
        else this.detail.set(null);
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
    if (!reply.ok) { this.error.set(reply.error.message); return; }
    const items = reply.value.items;
    const cards = new Map<number, LeadCard>();
    if (older) for (const card of this.cards()) cards.set(card.task, card);
    for (const card of [...items, ...(reply.value.pinned ?? [])]) cards.set(card.task, card);
    this.before = items.at(-1)?.task;
    this.cards.set([...cards.values()]);
    this.more.set(reply.value.more);
    this.requests.set(reply.value.requests ?? []);
    this.moreRequests.set(reply.value.moreRequests ?? false);
    const id = this.workspace.deskQuestion();
    if (id && !this.cards().some(c => c.question?.id === id)) {
      this.notice.set('That question was resolved. The next open choice is shown.');
      this.workspace.deskQuestion.set(this.questions()[0]?.question?.id ?? null);
    }
  }

  private async load(task: number): Promise<void> {
    const scope = this.workspace.scopeId();
    if (!scope || !this.valid(scope)) return;
    const generation = ++this.planRequest;
    this.loading.set(true);
    const reply = await this.api.workspaceLead(scope, task);
    if (!this.valid(scope) || generation !== this.planRequest || this.current()?.task !== task) return;
    this.loading.set(false);
    if (!reply.ok) { this.error.set(reply.error.message); return; }
    if (reply.value.goal.revision >= (this.goal()?.revision ?? 0)) this.detail.set(reply.value);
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
    this.workspace.showDesk(question && this.cards().some(c => c.question?.id === question) ? question : null);
    this.creating.set(false);
  }

  async open(target: LeadTarget): Promise<void> {
    const scope = this.workspace.scopeId();
    if (!scope) return;
    this.preview.set(null);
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
      this.showDesk(this.questions().find(c => c.task !== task)?.question?.id ?? null);
    }
    await this.refresh();
    if (task === this.current()?.task) {
      this.extra.set(null);
      if (reply.value.delivery) this.notice.set(reply.value.delivery === 'queued' ? 'Added to the conversation queue' : 'Message ' + reply.value.delivery);
      await this.load(task);
    }
    return reply.value;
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
    this.starting.set(true); this.busy.set(true); this.error.set('');
    const original = this.workspace.selected();
    try {
      const name = Array.from(brief.trim().split(/\r?\n/)[0] ?? '').slice(0, 76).join('');
      const created = await this.api.workspaceCreateTask(scope, { repoId: repo, name, requestId: crypto.randomUUID(), mode: 'new' });
      if (!this.valid(scope)) return false;
      if (!created.ok) throw new Error(created.error.message);
      const task = await this.ready(scope, created.value);
      if (!this.valid(scope)) return false;
      if (task.state !== 'ready') throw new Error('Review setup on ' + task.name + '. No message was sent.');
      const list = await this.api.workspaceSessions(scope, { taskId: task.id, view: 'roots', limit: 1 });
      if (!this.valid(scope)) return false;
      const session = list.ok ? list.value.items[0]?.id : undefined;
      if (!session) throw new Error('Open the new task to check its session. No message was sent.');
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
    } finally { if (this.workspace.scopeId() === scope) { this.busy.set(false); this.starting.set(false); } }
  }
}
