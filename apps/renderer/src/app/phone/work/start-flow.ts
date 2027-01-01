import { DestroyRef, effect, inject, signal } from '@angular/core';
import type { BackendResult, LeadLimits, SessionChatTarget, WorkspaceTask } from '@elevenex/shared';
import { SessionChatClient } from '../../backend/session-chat-client.service';
import { checkChatDelivery } from '../../session-chat/session-chat-delivery';
import { PhoneWorkspace } from '../phone-workspace';
import type { SavedStart, StartDraft, StartRequest } from './start-draft';
import { WorkPlaces } from './work-places';
import { agentAction, agentMatches, agentPage, checked, currentPreset, matchesStart, ownerOf, verifyBranch } from './work-guards';

/** Task creation and delivery have different receipts. Keep each boundary in
 * the draft before dispatch. Re-entry can read receipts but never replay a write. */
export class StartFlow {
  private readonly hub = inject(PhoneWorkspace);
  private readonly places = inject(WorkPlaces);
  private readonly api = this.hub.api;
  private readonly chat = inject(SessionChatClient);
  private readonly route = this.hub.nav.route();
  private readonly destroy = inject(DestroyRef);
  private controller?: AbortController;
  readonly ready = signal(false);
  readonly task = signal<WorkspaceTask | null>(null);
  readonly message = signal('');

  constructor(private readonly draft: StartDraft) {
    effect(onCleanup => {
      this.hub.scope();
      this.ready.set(false);
      onCleanup(() => this.controller?.abort());
    });
    const pause = () => { if (document.hidden) this.controller?.abort(); };
    if (this.hub.writing) document.addEventListener('visibilitychange', pause);
    this.destroy.onDestroy(() => {
      document.removeEventListener('visibilitychange', pause);
      this.controller?.abort();
    });
  }

  private here(scope: string): boolean {
    return !this.destroy.destroyed && this.hub.nav.route() === this.route && this.hub.scope() === scope;
  }

  private current(scope: string): void {
    if (!this.here(scope) || this.controller?.signal.aborted) throw new Error('Review the saved task before continuing.');
  }

  async submit(request: StartRequest | null, limits: LeadLimits): Promise<void> {
    const scope = this.hub.scope(), draft = this.draft, pending = draft.pending();
    if (!scope || !this.here(scope) || draft.busy() || draft.review() || !pending && !request || this.hub.writing && document.hidden) return;
    this.controller = new AbortController();
    draft.error.set('');
    this.message.set('');
    try {
      if (pending?.delivery || pending?.leadRequest) {
        draft.busy.set('Checking delivery');
        await this.checkDelivery(scope, pending);
        return;
      }
      if (pending && !pending.taskId) {
        draft.busy.set('Checking task');
        const { repoId, requestId } = pending.input;
        if (!requestId) throw new Error('Review your tasks in Projects before continuing.');
        const { task } = checked(await this.api.workspaceTaskRequest(scope, { repoId, requestId }));
        this.current(scope);
        if (!task || !matchesStart(pending, task)) {
          throw new Error('Creation is still unconfirmed. Check again or look in Projects. No second task was requested.');
        }
        draft.pending.set({ ...pending, taskId: task.id, taskBranch: task.state === 'ready' ? task.branchName : undefined });
        this.task.set(task);
        this.message.set('Found your task. Check setup before continuing.');
        return;
      }
      let start = pending;
      let task: WorkspaceTask;
      const sendNow = this.ready() || !pending && !request?.manual;
      this.ready.set(false);
      if (start?.taskId) {
        draft.busy.set('Checking workspace');
        task = checked(await this.api.workspaceTask(scope, start.taskId));
        this.current(scope);
        if (!matchesStart(start, task)) throw new Error('This task changed. Open it to review the workspace.');
        if (draft.recovered() && start.taskBranch !== undefined && start.taskBranch !== task.branchName ||
            sendNow && this.task()?.branchName !== task.branchName) {
          this.task.set(task);
          throw new Error('The task branch changed. Review it and check setup again.');
        }
      } else {
        if (!request) return;
        draft.busy.set('Checking choices');
        if (request.mode === 'lead') {
          if (request.input.mode !== 'new') throw new Error('A lead needs a new, isolated branch.');
          const page = checked(await this.api.workspaceLeads(scope));
          this.current(scope);
          this.checkLimits(page.optionalLeadLimits, limits);
        }
        await verifyBranch(this.api, scope, request.input);
        this.current(scope);
        draft.busy.set('Creating task');
        draft.pending.set(request);
        const result = await this.api.workspaceCreateTask(scope, request.input);
        if (!result.ok) {
          if (this.hub.scope() === scope && result.error.code === 'http') draft.pending.set(null);
          throw new Error(result.error.message);
        }
        if (this.hub.scope() !== scope) return;
        if (!matchesStart(request, result.value)) throw new Error('The task receipt didn’t match this project. Check the original request.');
        task = result.value;
        start = { ...request, taskId: task.id, taskBranch: task.state === 'ready' ? task.branchName : undefined };
        draft.pending.set(start);
        this.current(scope);
      }
      this.task.set(task);
      if (start.mode === 'plan') {
        await this.plan(scope, start, task);
        return;
      }
      if (task.state === 'preparing') {
        draft.busy.set('Preparing workspace');
        task = await this.waitForSetup(scope, task);
        this.current(scope);
        if (!matchesStart(start, task)) throw new Error('Check the workspace on your task.');
        this.task.set(task);
      }
      if (task.state !== 'ready') {
        throw new Error(task.state === 'failed' ? 'Your task was saved. Review setup on the task. No message was sent.' :
          'This task isn’t ready. Open it to check the workspace.');
      }
      draft.busy.set('Checking conversation');
      if (start.taskBranch === undefined) {
        start = { ...start, taskBranch: task.branchName };
        draft.pending.set(start);
      }
      if (!start.sessionId) {
        const roots = checked(await this.api.workspaceSessions(scope, { taskId: task.id, view: 'roots', limit: 2 }));
        this.current(scope);
        const row = roots.items[0];
        if (!row || row.taskId !== task.id || roots.items.length !== 1 || roots.nextCursor || row.status === 'archived') {
          throw new Error('Open the task to choose a conversation. Your brief is still here.');
        }
        start = { ...start, sessionId: row.id };
        draft.pending.set(start);
      }
      if (!start.sessionId) throw new Error('Open the task to check its first conversation.');
      const target = { taskId: task.id, sessionId: start.sessionId };
      if (!sendNow && !start.applying) {
        this.ready.set(true);
        this.message.set('Workspace ready. Review your agent and brief before sending.');
        return;
      }
      const [chat, team] = await Promise.all([
        agentPage(this.api, scope, target, this.controller.signal),
        this.api.workspaceLeads(scope, undefined, task.id),
      ]);
      this.current(scope);
      const desk = checked(team);
      if (ownerOf(desk, task.id)) throw new Error('This task belongs to a lead. Open Desk to continue.');
      if (chat.state.phase !== 'idle' || chat.state.queue.length || chat.before || chat.items.some(item => item.kind === 'user')) {
        throw new Error('The conversation has started. Review it before sending anything else.');
      }
      if (start.applying) {
        if (!agentMatches(start.applying, chat.state)) throw new Error('Couldn’t confirm the agent change. Review the conversation before continuing.');
        draft.pending.set({ ...start, applying: undefined });
        this.ready.set(true);
        this.message.set('Agent confirmed. Review the brief before sending.');
        return;
      }
      if (start.mode === 'lead') {
        this.checkLimits(desk.optionalLeadLimits, limits);
        for (const role of ['builder', 'verifier', 'investigator'] as const) {
          const picked = draft.team()[role];
          if (limits[role] && (limits[role] !== picked?.id || !currentPreset(picked, chat.state.presets))) {
            throw new Error('A team preset changed. Review team options.');
          }
        }
      }
      if (start.mode === 'lead' || start.input.mode === 'existing' || pending) {
        const git = checked(await this.api.workspaceGit(scope, task.id));
        this.current(scope);
        if (git.taskId !== task.id || git.conflicted || git.files || git.commitPhase || git.branch !== task.branchName ||
            start.mode === 'lead' && !task.branchName) {
          throw new Error('Check the branch and protect local or staged changes in Code first. Nothing was sent.');
        }
      }
      const text = draft.text().trim();
      if (!text) throw new Error('Write a brief before sending.');
      const choice = draft.agent(), action = agentAction(choice, chat.state);
      if (choice && action) {
        draft.busy.set('Choosing agent');
        draft.pending.set({ ...start, applying: choice });
        const result = await this.api.sessionChatCommand(scope, { ...target, action });
        if (this.hub.scope() === scope && (result.ok || result.error.code === 'http')) draft.pending.set(start);
        checked(result);
        this.current(scope);
        if (this.hub.writing) {
          this.ready.set(true);
          this.message.set('Agent changed. Review the brief before sending.');
          return;
        }
      }
      await this.deliver(scope, start, target, text, limits);
    } catch (issue) {
      if (this.here(scope)) draft.error.set(issue instanceof Error ? issue.message : 'Check the task before continuing.');
    } finally {
      this.controller = undefined;
      draft.busy.set('');
    }
  }

  private checkLimits(optional: boolean | undefined, limits: LeadLimits): void {
    const leads = this.hub.leads;
    if ((optional ?? true) !== leads.limitRules().optional) {
      void leads.refresh();
      throw new Error('The machine’s limits changed. Review team options before continuing.');
    }
    if (!leads.validLimits(limits)) throw new Error(leads.limitRules().guidance);
  }

  private async plan(scope: string, start: SavedStart, task: WorkspaceTask): Promise<void> {
    if (task.state === 'finished' || task.state === 'finishing') throw new Error('Open the closed task to review it.');
    if (task.stage !== 'planned') {
      this.draft.busy.set('Saving plan');
      const page = checked(await this.api.workspaceLeads(scope, undefined, task.id));
      this.current(scope);
      if (ownerOf(page, task.id)) throw new Error('This task belongs to a lead. Open Desk to continue.');
      const saved = checked(await this.api.workspaceSetStage(scope, { taskId: task.id, stage: 'planned' }));
      this.current(scope);
      if (!matchesStart(start, saved) || saved.stage !== 'planned') throw new Error('Check the stage on the saved task.');
    }
    if (this.draft.text().trim()) {
      // The stage is durable. The optional unsent brief stays on this phone.
      this.draft.pending.set({ ...start, mode: 'task', planned: true, manual: true });
      this.places.saveForLater(this.draft);
    } else this.draft.complete();
    this.hub.nav.open({ screen: 'task', taskId: task.id });
  }

  /** Subscribe before checking the saved row. Setup may finish before the
   * creation reply arrives, or at any point during that read. */
  private waitForSetup(scope: string, task: WorkspaceTask): Promise<WorkspaceTask> {
    const signal = this.controller!.signal;
    return new Promise((resolve, reject) => {
      let active = true;
      const release = () => {
        active = false;
        clearTimeout(timer);
        sub.unsubscribe();
        signal.removeEventListener('abort', stop);
      };
      const stop = () => { release(); reject(new Error('Setup can continue on the machine. Check your saved task.')); };
      const accept = (row: WorkspaceTask) => {
        if (!active || row.id !== task.id || !this.here(scope)) return;
        if (row.repoId !== task.repoId || row.projectId !== task.projectId) { stop(); return; }
        this.task.set(row);
        if (row.state !== 'preparing') { release(); resolve(row); }
      };
      const timer = setTimeout(stop, 90_000);
      const sub = this.hub.store.taskChanges.subscribe(accept);
      signal.addEventListener('abort', stop, { once: true });
      void this.api.workspaceTask(scope, task.id).then(result => {
        if (!active) return;
        if (result.ok) accept(result.value);
        else { release(); reject(new Error(result.error.message)); }
      }).catch(() => { if (active) stop(); });
    });
  }

  private async deliver(scope: string, start: SavedStart, target: SessionChatTarget, text: string, limits: LeadLimits): Promise<void> {
    this.current(scope);
    const id = crypto.randomUUID(), goal = start.mode === 'lead';
    this.draft.busy.set(goal ? 'Starting lead' : 'Sending brief');
    this.draft.pending.set(goal ? { ...start, leadRequest: id } : { ...start, delivery: id });
    let result: BackendResult<unknown>;
    if (goal) {
      const receipt = await this.api.workspaceChangeLead(scope, {
        task: target.taskId, requestId: id, revision: 0,
        command: { action: 'start', session: target.sessionId, brief: text, limits },
      });
      if (receipt.ok && (receipt.value.task !== target.taskId || receipt.value.session !== target.sessionId)) {
        throw new Error('Check the lead on Desk. The receipt didn’t match this conversation.');
      }
      result = receipt;
    } else {
      result = await this.api.sessionChatCommand(scope, {
        ...target, action: { type: 'send', text, queue: false }, deliveryId: id,
      });
    }
    if (this.hub.scope() !== scope) return;
    if (!result.ok) {
      if (result.error.code === 'http') this.draft.pending.set(start);
      throw new Error(result.error.message);
    }
    this.done(scope, start, target);
  }

  private async checkDelivery(scope: string, start: SavedStart): Promise<void> {
    if (!start.taskId || !start.sessionId) return;
    const target = { taskId: start.taskId, sessionId: start.sessionId };
    if (start.delivery) {
      const status = await checkChatDelivery(this.chat, scope, target, start.delivery, this.controller!.signal, [0]);
      this.current(scope);
      if (status === 'failed') {
        this.draft.pending.set({ ...start, delivery: undefined });
        throw new Error('The machine rejected this brief. Review it and check setup before sending again.');
      }
      if (status === 'pending') throw new Error('The machine is still processing the brief. Check again in a moment.');
      if (status !== 'accepted') throw new Error('Check delivery in the conversation. The brief hasn’t been resent.');
    } else {
      const detail = checked(await this.api.workspaceLead(scope, target.taskId));
      this.current(scope);
      if (detail.goal.task !== target.taskId || detail.goal.session !== target.sessionId || detail.goal.brief !== this.draft.text().trim()) {
        throw new Error('Check the plan on Desk. The brief hasn’t been resent.');
      }
    }
    this.done(scope, start, target);
  }

  private done(scope: string, start: SavedStart, target: SessionChatTarget): void {
    if (this.hub.scope() !== scope) return;
    this.draft.complete();
    if (start.mode === 'lead') void this.hub.leads.refresh();
    if (!this.here(scope)) return;
    this.hub.nav.thread(target, start.mode === 'lead' ? 'desk' : 'threads');
  }
}
