import { DestroyRef, computed, effect, inject, signal, untracked, type Signal } from '@angular/core';
import type { LeadDetail, LeadGoal, LeadTarget, WorkspaceChange } from '@elevenex/shared';
import { goalView } from '../../leads/goal-view';
import { workerRow } from '../../leads/lead-view';
import { PhoneWorkspace } from '../phone-workspace';
import { ThreadDirectory } from '../threads/thread-directory';
import { exchanges, permitted, sameDecision, type DeskCommand, type LeadRoute } from './desk-model';
import { injectDesk, messageKey, type MessageContext } from './desk-session';

/** One detail route. The machine owns the shared read, this page owns the right to display it. */
export class DeskPlan {
  readonly hub = inject(PhoneWorkspace);
  readonly desk = injectDesk();
  readonly now = inject(ThreadDirectory).now;
  private readonly destroy = inject(DestroyRef);
  private readonly leads = this.hub.leads;
  readonly target = computed<LeadTarget>(() => ({ task: this.route().taskId, session: this.route().sessionId }));
  readonly place = computed(() => this.desk.place(this.target()));
  private readonly listed = computed(() => this.leads.cards().find(card => card.task === this.target().task));
  private readonly closed = computed(() => this.leads.closed().find(row => row.task === this.target().task));
  readonly card = computed(() => this.listed()?.session === this.target().session ? this.listed() : undefined);
  readonly current = computed(() => this.route() === this.hub.nav.route() && !this.destroy.destroyed);
  readonly notice = computed(() => {
    const notice = this.desk.notice(this.target()), goal = this.goal();
    if (notice?.accepted && (!goal || goal.candidate !== notice.accepted || goal.proof?.stale)) return;
    return notice;
  });
  readonly pending = computed(() => this.desk.pending(this.target().task));
  readonly error = signal('');
  readonly loading = signal(true);
  private readonly snapshot = signal<{ scope: string; detail: LeadDetail } | null>(null);
  readonly detail = computed(() => {
    const snapshot = this.snapshot(), target = this.target();
    if (!snapshot || snapshot.detail.goal.task !== target.task || snapshot.detail.goal.session !== target.session) return null;
    return snapshot.detail;
  });
  readonly goal = computed(() => this.detail()?.goal);
  readonly title = computed(() => this.goal()?.title ?? this.card()?.title ?? 'Lead');
  readonly project = computed(() => this.card()?.projectName ?? this.hub.task()?.projectName ??
    this.hub.projects().get(this.goal()?.project ?? 0)?.name ?? 'Desk');
  readonly finished = computed(() => this.hub.task()?.state === 'finished' || this.closed()?.session === this.target().session);
  readonly talks = computed(() => {
    const detail = this.detail();
    return detail ? exchanges(detail, this.card()?.talks?.[0]) : [];
  });
  readonly outdated = computed(() => {
    const goal = this.goal(), card = this.listed(), closed = this.closed();
    return !goal || this.snapshot()?.scope !== this.hub.scope() || this.hub.task()?.projectId !== goal.project ||
      !!closed && (closed.session !== goal.session || closed.revision > goal.revision) ||
      !!card && (card.session !== goal.session || card.revision > goal.revision ||
      card.revision === goal.revision && (card.paused !== goal.paused || card.question?.id !== goal.question?.id ||
        !!card.stale && !!goal.proof && !goal.proof.stale));
  });
  readonly disabled = computed(() => !this.current() || !this.hub.scope() || !!this.hub.error() || this.loading() || this.pending() ||
    !this.leads.known() || this.outdated() || !!this.error() || this.notice()?.kind === 'unknown');
  // LeadStore.known also settles on failure. Only a successful machine page establishes its budget contract.
  readonly limitsKnown = computed(() => this.leads.known() && !this.leads.error() && this.leads.cards().length > 0);
  readonly live = computed(() => {
    const detail = this.detail();
    if (this.leads.goal()?.task === detail?.goal.task && this.leads.goal()?.session === detail?.goal.session &&
        this.leads.goal()?.revision === detail?.goal.revision) return this.leads.live();
    return new Map(detail?.live.map(row => [row.session, row]));
  });
  readonly git = computed(() => {
    const git = this.hub.store.shownGit()?.summary;
    return git?.taskId === this.target().task ? git : null;
  });
  readonly running = computed(() => {
    const card = this.card();
    return card ? this.leads.working(card) : [...this.live().values()].filter(row => row.status === 'running').length;
  });
  readonly view = computed(() => {
    const card = this.card(), goal = this.goal();
    return goalView(goal ?? null, !!this.running(), card ? this.leads.summary(card).since : 0, this.git(),
      !!card?.stopped || this.live().get(this.target().session)?.status === 'failed');
  });
  readonly rows = computed(() => {
    const goal = this.goal(), live = this.live();
    return goal?.workers.map(w => workerRow(w, goal, live.get(w.session))) ?? [];
  });

  private generation = 0;
  private reading = false;
  private again = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(readonly route: Signal<LeadRoute>) {
    effect(onCleanup => {
      const scope = this.hub.scope(), active = this.current(), target = this.target();
      if (!active || !scope) return;
      untracked(() => this.refresh());
      const updates = this.hub.store.leadChanges.subscribe(change => {
        if (this.hub.scope() !== scope || !this.current()) return;
        if (this.affected(change, target)) this.invalidate();
      });
      onCleanup(() => {
        this.generation++;
        this.reading = this.again = false;
        clearTimeout(this.timer);
        this.timer = undefined;
        updates.unsubscribe();
      });
    });
    effect(() => {
      const revision = this.card()?.revision ?? this.closed()?.revision, goal = this.goal(), scope = this.hub.scope();
      if (scope && this.current() && goal && revision && goal.revision < revision)
        untracked(() => this.invalidate());
    });
    // The existing workspace stream is the only one that can watch Git and "doing".
    // Select only a matching loaded row, never replace the directory to find an older task.
    effect(() => {
      const goal = this.goal(), scope = this.hub.scope(), store = this.hub.store;
      if (!this.current() || this.route().question || !goal || !scope || this.snapshot()?.scope !== scope ||
          this.finished() || store.loading() || store.restoring() || store.selected()?.sessionId === goal.session) return;
      if (store.conversations().get(goal.task)?.rows.some(row => row.id === goal.session && row.taskId === goal.task))
        untracked(() => store.selectSession({ taskId: String(goal.task), sessionId: String(goal.session) }));
    });
  }

  private affected(change: WorkspaceChange, target: LeadTarget): boolean {
    if (change.reset || change.leads?.includes(target.task) || change.tasks.some(task => task.id === target.task)) return true;
    if (change.git && change.git.taskId === target.task && this.goal()?.proof &&
        change.git.changesRevision !== this.git()?.changesRevision) return true;
    if (!change.sessions.length && !change.gone.length) return false;
    const sessions = new Set([target.session, ...(this.goal()?.workers ?? []).map(w => w.session)]);
    return change.sessions.some(row => sessions.has(row.id)) || change.gone.some(id => sessions.has(id));
  }

  owns(scope: string | null, route: LeadRoute): boolean {
    return !this.destroy.destroyed && !!scope && this.hub.scope() === scope && this.hub.nav.route() === route;
  }

  private invalidate(): void {
    if (this.reading) { this.again = true; return; }
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => this.refresh(true), 80);
  }

  refresh(background = false): void {
    const scope = this.hub.scope(), route = this.route();
    if (!scope || !this.current() || this.destroy.destroyed) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.reading) { this.again = true; return; }
    this.reading = true;
    const generation = ++this.generation;
    if (!background || !this.goal()) {
      this.loading.set(true);
      this.error.set('');
    }
    void this.leads.readPlan(route.taskId).then(reply => {
      if (generation !== this.generation || !this.owns(scope, route)) return;
      this.reading = false;
      // Continuous worker activity must not starve the screen. Keep a valid response,
      // then coalesce any invalidations received while the request was in flight.
      if (this.again) { this.again = false; this.invalidate(); }
      this.loading.set(false);
      if (!reply.ok) { this.error.set(reply.error.message); return; }
      const goal = reply.value.goal;
      if (goal.task !== route.taskId || goal.session !== route.sessionId ||
          this.hub.task() && this.hub.task()?.projectId !== goal.project) {
        this.snapshot.set(null);
        this.error.set('This link no longer matches the lead conversation.');
        return;
      }
      if (goal.revision < (this.card()?.revision ?? 0) || this.snapshot()?.scope === scope && goal.revision < (this.goal()?.revision ?? 0)) {
        this.error.set('The plan changed while it was loading. Refresh to see the latest work.');
        return;
      }
      this.error.set('');
      this.snapshot.set({ scope, detail: reply.value });
    });
  }

  retry(): void {
    if (!this.hub.scope() || this.hub.error()) this.hub.retry();
    else {
      this.refresh();
      if (!this.limitsKnown() || this.outdated()) void this.leads.retry();
    }
  }

  question(goal: LeadGoal): void {
    if (goal.question) this.hub.nav.open({ screen: 'lead', taskId: goal.task, sessionId: goal.session, question: goal.question.id });
  }

  changes(taskId = this.route().taskId): void {
    this.hub.nav.open({ screen: 'changes', taskId, comparison: this.git()?.taskId === taskId && this.git()?.files ? 'uncommitted' : 'branch' });
  }

  compose(context: MessageContext | null, suggestion = ''): void {
    const goal = this.goal();
    if (!goal) return;
    const key = messageKey(goal, context);
    if (suggestion && !this.desk.draft(key)) this.desk.write(key, suggestion);
    this.place().context.set(context);
    this.place().section.set('Replies');
  }

  async change(goal: LeadGoal, command: DeskCommand): Promise<boolean> {
    const detail = this.detail(), scope = this.hub.scope(), route = this.route();
    if (!scope || this.disabled() || this.destroy.destroyed || detail?.goal !== goal || !permitted(detail, command, this.talks(), this.finished())) return false;
    if (route.question && goal.question?.id !== route.question) return false;
    if (command.action === 'limits' && (!this.limitsKnown() || !this.leads.validLimits(command.limits))) return false;
    const preflight = async () => {
      const fresh = await this.leads.readPlan(goal.task, true);
      if (!this.owns(scope, route) || this.hub.writing && document.hidden) return false;
      if (!fresh.ok) { this.error.set(fresh.error.message); return false; }
      if (this.outdated() || this.goal()?.revision !== goal.revision || !sameDecision(detail, fresh.value, command) ||
          command.action === 'limits' && (!this.limitsKnown() || !this.leads.validLimits(command.limits)) ||
          !permitted(fresh.value, command, exchanges(fresh.value, this.card()?.talks?.[0]), this.finished())) {
        this.error.set('The work changed. Refresh and review it before continuing.');
        return false;
      }
      return true;
    };
    const confirmed = await this.desk.run(goal, command, preflight);
    if (this.owns(scope, route) && !this.error()) this.refresh();
    return confirmed;
  }
}
