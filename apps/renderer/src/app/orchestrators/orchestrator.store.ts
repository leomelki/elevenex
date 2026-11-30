import { computed, DestroyRef, effect, inject, Injectable, linkedSignal, signal, untracked } from '@angular/core';
import type { OrchestratorAnswer, OrchestratorCreate, OrchestratorPage, OrchestratorSummary, OrchestratorWork, TaskArtefactAddress } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WorkspaceStore } from '../workspace/workspace.store';
import { OrchestratorWindow } from './orchestrator-window';

export type OrchestratorTab = 'conversation' | 'tasks' | 'decisions';

@Injectable()
export class OrchestratorStore {
  readonly workspace = inject(WorkspaceStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  readonly list = new OrchestratorWindow<OrchestratorPage<OrchestratorSummary>>();
  readonly work = new OrchestratorWindow<OrchestratorWork>();
  readonly tab = signal<OrchestratorTab>('conversation');
  readonly needsYou = signal(false);
  readonly answered = signal(false);
  readonly after = signal<number | undefined>(undefined);
  readonly tasksAfter = signal<number | undefined>(undefined);
  readonly questionsAfter = signal<number | undefined>(undefined);
  readonly creating = signal(false);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly mutationError = signal('');
  readonly worker = signal<{ taskId: number; sessionId: number; title: string; archived?: boolean } | null>(null);
  readonly evidence = signal<TaskArtefactAddress | null>(null);
  private readonly location = computed(() => {
    const ws = this.workspace;
    if (!ws.orchestratorsAvailable() || !ws.scopeId()) return null;
    return { scope: ws.scopeId()!, project: ws.activeProject() === 'all' ? null : Number(ws.activeProject()) };
  }, { equal: (a, b) => a?.scope === b?.scope && a?.project === b?.project });
  private readonly context = computed(() => this.workspace.orchestratorsOpen() && !this.workspace.offline() ? this.location() : null);
  readonly selected = linkedSignal({ source: this.location, computation: (): OrchestratorSummary | null => null });
  readonly selection = computed(() => {
    const root = this.selected(), scopeId = this.context()?.scope, worker = this.worker();
    return scopeId && root ? { scopeId, taskId: worker?.taskId ?? root.workspaceId, sessionId: worker?.sessionId ?? root.sessionId } : null;
  });
  readonly current = computed(() => {
    const row = this.list.value()?.items.find(item => item.sessionId === this.selected()?.sessionId) ?? this.selected();
    const work = this.work.value();
    return row && work?.sessionId === row.sessionId ? { ...row, pendingQuestions: work.pendingQuestions } : row;
  });
  private mutation?: object;

  constructor() {
    effect(() => {
      this.location();
      untracked(() => {
        this.mutation = undefined; this.busy.set(false); this.creating.set(false);
        this.after.set(undefined); this.needsYou.set(false); this.clearDetail();
      });
    });
    effect(() => {
      const ctx = this.context(), after = this.after(), needsYou = this.needsYou();
      untracked(() => this.list.connect(ctx ? JSON.stringify([ctx, after, needsYou]) : '',
        ctx ? () => this.bridge.workspaceOrchestrators(ctx.scope, { projectId: ctx.project, after, needsYou }) : undefined));
    });
    effect(() => {
      const root = this.selected(), ctx = this.context(), tasksAfter = this.tasksAfter(), questionsAfter = this.questionsAfter(), answered = this.answered();
      untracked(() => this.work.connect(ctx && root ? JSON.stringify([ctx, root.sessionId, tasksAfter, questionsAfter, answered]) : '',
        ctx && root ? () => this.bridge.workspaceOrchestratorWork(ctx.scope, { sessionId: root.sessionId, tasksAfter, questionsAfter, answered }) : undefined));
    });
    effect(() => {
      this.workspace.orchestratorRevision();
      untracked(() => { void this.list.refresh(); void this.work.refresh(); });
    });
    inject(DestroyRef).onDestroy(() => {
      this.mutation = undefined; this.list.connect(''); this.work.connect('');
    });
  }

  async openParent(source: { scopeId: string; sessionId: number }, sessionId: number, workspaceId?: number): Promise<boolean> {
    const current = () => this.workspace.selected() === source && !this.workspace.orchestratorsOpen() && !this.workspace.offline();
    if (!current()) return false;
    const result = await this.bridge.workspaceOrchestrators(source.scopeId, { projectId: null, sessionId });
    const row = result.ok ? result.value.items[0] : undefined;
    if (!current() || !row || row.sessionId !== sessionId || row.workspaceId !== workspaceId) return false;
    this.workspace.orchestratorsOpen.set(true); this.select(row); this.tab.set('conversation');
    return true;
  }

  filter(needsYou: boolean): void { this.after.set(undefined); this.needsYou.set(needsYou); }

  select(row: OrchestratorSummary): void {
    this.mutation = undefined; this.busy.set(false);
    this.clearDetail(); this.creating.set(false); this.selected.set(row);
    this.tab.set(row.pendingQuestions ? 'decisions' : row.unconfirmedReturns ? 'tasks' : 'conversation');
  }

  start(): void {
    this.mutation = undefined; this.busy.set(false);
    this.clearDetail(); this.selected.set(null); this.creating.set(true);
  }

  private clearDetail(): void {
    this.worker.set(null); this.evidence.set(null); this.answered.set(false); this.tasksAfter.set(undefined);
    this.questionsAfter.set(undefined); this.message.set(''); this.mutationError.set('');
  }

  async create(input: OrchestratorCreate): Promise<void> {
    const ctx = this.context();
    if (!ctx || this.busy()) return;
    const token = this.mutation = {};
    this.busy.set(true); this.mutationError.set('');
    try {
      const result = await this.bridge.workspaceCreateOrchestrator(ctx.scope, input);
      if (token !== this.mutation || this.context() !== ctx) return;
      if (!result.ok) { this.mutationError.set(result.error.message); return; }
      this.filter(false); this.select(result.value);
      void this.list.refresh();
    } catch {
      if (token === this.mutation) this.mutationError.set('Creation could not be confirmed. Retry this request to recover its receipt.');
    } finally { if (token === this.mutation) this.busy.set(false); }
  }

  async answer(questionId: number, answer: string): Promise<void> {
    const ctx = this.context(), root = this.selected();
    if (!ctx || !root || this.busy()) return;
    if (!answer.trim() || answer.length > 4000) { this.mutationError.set('Enter an answer of up to 4,000 characters.'); return; }
    const token = this.mutation = {};
    this.busy.set(true); this.mutationError.set(''); this.message.set('');
    const input: OrchestratorAnswer = { sessionId: root.sessionId, questionId, answer };
    try {
      const result = await this.bridge.workspaceAnswerOrchestrator(ctx.scope, input);
      if (token !== this.mutation || this.context() !== ctx || this.selected() !== root) return;
      if (result.ok) this.message.set('Answer sent to ' + root.name + '.');
      else this.mutationError.set(result.error.message + ' Check answered decisions for the saved reply.');
    } catch {
      if (token === this.mutation && this.selected() === root) this.mutationError.set('Delivery could not be confirmed. Check answered decisions.');
    } finally {
      if (token === this.mutation) { this.busy.set(false); void this.list.refresh(); void this.work.refresh(); }
    }
  }
}
