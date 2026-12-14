import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { BackendResult, LeadAgentPreset, LeadAutonomy, LeadDetail, LeadInput, LeadOwnershipReceipt, LeadResult, LeadRule, LeadSummary } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { WorkspaceStore, type TaskOwner } from '../../workspace/workspace.store';
import { LeadsPreferenceService } from './leads-preference.service';
import { callLead, outcomeUnknown } from './leads-client';

/** Leads loaded per sidebar page; the outline reveals six at a time from this window. */
const leadPage = 24;
/** Detail (plan entries) is kept only for the selected and visibly open leads. */
const detailLimit = 8;

interface OwnershipOverride { readonly leadId: number | null; readonly version: number }

/** A public message link. Side questions stay local to the lead's own feed. */
export interface LeadDestination {
  readonly rootId?: number;
  readonly messageId?: number;
  /** A direct result jump must match the request that advertised this reply. */
  readonly sourceMessageId?: number;
  /** When jumping from an answer, require the matching original user message. */
  readonly resultMessageId?: number;
  readonly view?: 'main' | 'threads';
}

/** The main area shows a lead, the Needs you queue or WorkStart instead of a session. */
export type LeadsMainView =
  | { readonly kind: 'lead'; readonly scopeId: string; readonly leadId: number; readonly destination?: LeadDestination }
  | { readonly kind: 'queue'; readonly scopeId: string; readonly key: string | null }
  | { readonly kind: 'start'; readonly scopeId: string; readonly mode: 'task' | 'lead' };

export interface OwnershipMove {
  readonly taskId: number;
  readonly kind: 'release' | 'adopt';
  readonly receipt: LeadOwnershipReceipt;
  /** The owner before this move; Undo restores it while the version is unchanged. */
  readonly previous: TaskOwner | null;
  readonly taskTitle: string;
  readonly leadTitle: string;
}

/**
 * Per-window owner of lead summaries, the selected lead's detail, sidebar
 * disclosure and ownership moves. Every read carries the scope that supplied
 * its IDs and a generation; late replies for another scope, project or lead are
 * dropped. Mutations are never replayed: an unknown outcome reconciles first.
 */
@Injectable()
export class LeadsStore {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly backend = inject(BackendClientService);
  private readonly workspace = inject(WorkspaceStore);
  private readonly preference = inject(LeadsPreferenceService);

  /** Engine capability, bridge support and the device opt-in must all agree. */
  readonly enabled = computed(() => this.preference.enabled() && this.workspace.leadsAvailable() && !!this.bridge.leadsList);
  /** The desktop can ask for a new lead conversation; the lead's detail says whether its engine can. */
  readonly newConversationSupported = !!this.bridge.leadsNewConversation;
  readonly scopeId = computed(() => this.enabled() ? this.workspace.leadsScopeId() : null);
  private readonly projectFilter = computed(() => { const project = this.workspace.activeProject(); return project === 'all' ? null : Number(project); });

  private readonly summaryRecords = signal<readonly LeadSummary[]>([]);
  /** One explicitly opened lead can sit outside the current page. Its row is
   * transient and never changes the cursor or the number of records refreshed. */
  readonly summaries = computed<readonly LeadSummary[]>(() => {
    const records = this.forProject(this.summaryRecords());
    const detail = this.selectedDetail(), project = this.projectFilter();
    if (!detail || detail.state === 'closed' || project !== null && detail.projectId !== project ||
        records.some(row => row.id === detail.id)) return records;
    return [summaryOf(detail), ...records];
  });
  readonly hasMore = signal(false);
  readonly loading = signal(false);
  /** A next page (not a refresh) is being read. */
  readonly loadingMore = signal(false);
  readonly error = signal<string | null>(null);
  private cursor: string | null = null;
  private generation = 0;
  private requestEpoch?: number;
  private requestProject?: number | null;
  private snapshotScope: string | null = null;
  private listReload = 0;
  private listRead?: Promise<void>;

  private readonly detailRecords = signal<ReadonlyMap<number, LeadDetail>>(new Map());
  readonly details = this.detailRecords.asReadonly();
  private readonly detailReads = new Map<number, Promise<void>>();
  private readonly detailTickets = new Map<number, number>();
  private detailTicket = 0;
  readonly detailErrors = signal<ReadonlyMap<number, string>>(new Map());
  /** Leads a mounted view (the Tasks panel beside the queue) shows outside the sidebar's own choice. */
  private readonly watchedDetails = signal<readonly number[]>([]);

  readonly main = signal<LeadsMainView | null>(null);
  private sessionAtOpen: ReturnType<WorkspaceStore['selected']> = null;
  readonly selectedLeadId = computed(() => { const view = this.viewing(); return view?.kind === 'lead' ? view.leadId : null; });
  readonly selectedLead = computed(() => {
    const id = this.selectedLeadId();
    return id === null ? null : this.summaryRecords().find(lead => lead.id === id) ?? this.closedRecords().find(lead => lead.id === id) ?? this.detailRecords().get(id) ?? null;
  });

  /**
   * Closed leads, read only while the Closed view is open, in bounded pages.
   * Kept apart from the open window so neither list ever shows the other's rows.
   */
  private readonly closedRecords = signal<readonly LeadSummary[]>([]);
  readonly closedLeads = computed(() => this.forProject(this.closedRecords()));
  readonly closedHasMore = signal(false);
  readonly closedLoading = signal(false);
  readonly closedError = signal<string | null>(null);
  private closedCursor: string | null = null;
  private closedGeneration = 0;
  private closedReload = 0;
  private closedRead?: Promise<void>;
  readonly selectedDetail = computed(() => { const id = this.selectedLeadId(); return id === null ? null : this.detailRecords().get(id) ?? null; });

  /** Explicit user folds (true = open); absent means open while selected. */
  readonly folds = signal<ReadonlyMap<string, boolean>>(new Map());
  readonly sectionCollapsed = signal(false);
  /** Explicit task folds under leads (true = collapsed); absent tasks use the outline's density default. */
  readonly taskFolds = signal<ReadonlyMap<string, boolean>>(new Map());
  setTaskFold(taskId: string, collapsed: boolean): void {
    this.taskFolds.update(folds => new Map([...[...folds].filter(([id]) => id !== taskId), [taskId, collapsed] as const].slice(-200)));
  }

  /** Move receipts bridge the gap until the task window reports that version. */
  private readonly ownershipOverrides = signal<ReadonlyMap<string, OwnershipOverride>>(new Map());
  readonly owners = computed<ReadonlyMap<string, TaskOwner>>(() => {
    const owners = new Map(this.workspace.taskOwners());
    for (const [taskId, owner] of this.ownershipOverrides()) {
      if ((owners.get(taskId)?.version ?? this.workspace.taskOwnershipVersion(Number(taskId))) >= owner.version) continue;
      if (owner.leadId !== null) owners.set(taskId, { leadId: owner.leadId, version: owner.version }); else owners.delete(taskId);
    }
    return owners;
  });
  /** The ownership version a move must expect, for led and unowned tasks alike. */
  ownershipVersion(taskId: number): number {
    const key = String(taskId);
    const reported = this.workspace.taskOwners().get(key)?.version ?? this.workspace.taskOwnershipVersion(taskId);
    return Math.max(reported, this.ownershipOverrides().get(key)?.version ?? 0);
  }
  readonly moving = signal<ReadonlySet<number>>(new Set());
  readonly lastMove = signal<OwnershipMove | null>(null);
  /**
   * Tasks you took over, with the lead they came from, so the owner line keeps
   * offering Give back after the receipt toast is gone. Bounded; a later move clears it.
   */
  readonly takenOver = signal<ReadonlyMap<number, { readonly leadId: number; readonly leadTitle: string }>>(new Map());
  readonly moveError = signal<string | null>(null);

  readonly busy = signal(false);
  /** A mutation's outcome is unknown; the view offers Check (reconcile), never a blind retry. */
  readonly uncertain = signal<string | null>(null);
  readonly messageStates = signal<ReadonlyMap<string, 'sending' | { readonly error: string }>>(new Map());
  readonly rules = signal<{ readonly leadId: number; readonly items: readonly LeadRule[]; readonly loading: boolean; readonly error: string | null } | null>(null);
  readonly creating = signal<{ readonly requestId: string; readonly error: string | null; readonly uncertain: boolean } | null>(null);
  private creationKey: string | null = null;
  private disposed = false;

  constructor() {
    // Keep the last successful page while its transport lease is replaced.
    let previousEpoch: number | undefined, previousProject: number | null | undefined;
    effect(() => {
      const epoch = this.workspace.navigationEpoch(), enabled = this.enabled();
      const scope = this.scopeId(), project = this.projectFilter();
      const newWorkspace = epoch !== previousEpoch || !enabled;
      const newProject = project !== previousProject;
      previousEpoch = epoch; previousProject = project;
      untracked(() => {
        this.invalidateRequests();
        this.requestEpoch = epoch;
        this.requestProject = project;
        if (newWorkspace) this.clearSnapshot();
        if (newProject) { this.cursor = null; this.hasMore.set(false); }
        if (!scope) { this.hasMore.set(false); return; }
        this.snapshotScope = scope;
        const view = this.main();
        if (view && view.scopeId !== scope) this.main.set({ ...view, scopeId: scope });
        void this.reloadList();
        this.reloadDetails();
      });
    });
    // Leaving Closed drops its snapshot. A lease change only invalidates its requests.
    effect(() => {
      const closed = this.enabled() && this.workspace.closed(), scope = this.scopeId();
      void this.workspace.navigationEpoch();
      void this.projectFilter();
      untracked(() => {
        this.closedGeneration++;
        this.closedRead = undefined; this.closedCursor = null;
        this.closedHasMore.set(false); this.closedError.set(null); this.closedLoading.set(false);
        if (!closed) this.closedRecords.set([]);
        if (closed && scope) void this.reloadClosed();
      });
    });
    // Engine revision change: refetch only the loaded window and visible detail.
    // The first revision seen for a scope is covered by the reset's initial read.
    let seen: { scope: string; revision: number } | null = null;
    effect(() => {
      const revision = this.workspace.leadsRevision(), scope = this.scopeId();
      if (scope === null || revision === null) return;
      const previous = seen;
      seen = { scope, revision };
      if (previous?.scope !== scope || previous.revision === revision) return;
      untracked(() => {
        const changes=this.workspace.leadChanges?.();
        const delta=changes?.from===previous.revision?changes:undefined;
        void this.reloadList(); this.reloadDetails(delta?.ids);
        if ((!delta || delta.closed) && this.workspace.closed()) void this.reloadClosed();
      });
    });
    // Load detail for leads whose plan is visible, evicting the rest.
    effect(() => {
      const wanted = this.visibleDetailIds(), scope = this.scopeId();
      if (!scope) return;
      untracked(() => {
        const kept = new Map([...this.detailRecords()].filter(([id]) => wanted.includes(id)));
        if (kept.size !== this.detailRecords().size) this.detailRecords.set(kept);
        for (const id of wanted) if (!kept.has(id)) void this.loadDetail(id);
      });
    });
    // A task window that reports the moved version retires the receipt.
    effect(() => {
      const reported = this.workspace.taskOwners(), overrides = this.ownershipOverrides();
      if (!overrides.size) return;
      const remaining = new Map([...overrides].filter(([taskId, owner]) =>
        (reported.get(taskId)?.version ?? this.workspace.taskOwnershipVersion(Number(taskId))) < owner.version));
      if (remaining.size !== overrides.size) untracked(() => this.ownershipOverrides.set(remaining));
    });
    // Choosing a session in navigation returns the main area to that chat.
    let previous = this.workspace.selected();
    effect(() => {
      const selected = this.workspace.selected(), restoring = this.workspace.restoring();
      if (selected === previous) return;
      const sameSession = selected?.taskId === previous?.taskId && selected?.sessionId === previous?.sessionId;
      previous = selected;
      if (selected && !restoring && !sameSession) untracked(() => {
        // A lead explicitly opened after this selection wins over its queued navigation effect.
        if (this.main()?.kind !== 'queue' && selected !== this.sessionAtOpen) this.main.set(null);
      });
    });
    inject(DestroyRef).onDestroy(() => { this.disposed = true; this.generation++; });
  }

  /** Leads whose entries the sidebar or main area currently shows. */
  readonly visibleDetailIds = computed(() => {
    const ids: number[] = [];
    const selected = this.selectedLeadId();
    if (selected !== null) ids.push(selected);
    const task = this.workspace.taskSelection();
    const owner = task ? this.owners().get(String(task.taskId))?.leadId : undefined;
    if (owner !== undefined && !ids.includes(owner)) ids.push(owner);
    for (const id of this.watchedDetails()) if (!ids.includes(id)) ids.push(id);
    for (const [id, open] of this.folds()) {
      const leadId = Number(id);
      if (open && !ids.includes(leadId) && this.summaries().some(lead => lead.id === leadId)) ids.push(leadId);
    }
    return ids.slice(0, detailLimit);
  }, { equal: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]) });

  /**
   * Keeps a lead's detail loaded while the caller shows it; the returned
   * function releases it. The caller owns the lifetime (an effect's cleanup).
   */
  watchDetail(leadId: number): () => void {
    this.watchedDetails.update(ids => [...ids, leadId]);
    return () => this.watchedDetails.update(ids => { const at = ids.indexOf(leadId); return at < 0 ? ids : [...ids.slice(0, at), ...ids.slice(at + 1)]; });
  }

  open(view: LeadsMainView['kind'], options: { readonly leadId?: number; readonly destination?: LeadDestination; readonly key?: string | null; readonly mode?: 'task' | 'lead' } = {}): void {
    const scopeId = this.scopeId() ?? (view === 'lead' && this.enabled() ? this.snapshotScope : null);
    if (!scopeId) return;
    this.workspace.setOverview(false);
    this.sessionAtOpen = this.workspace.selected();
    if (view === 'lead' && options.leadId !== undefined) this.main.set({ kind: 'lead', scopeId, leadId: options.leadId, ...(options.destination && { destination: options.destination }) });
    else if (view === 'queue') this.main.set({ kind: 'queue', scopeId, key: options.key ?? null });
    else if (view === 'start') this.main.set({ kind: 'start', scopeId, mode: options.mode ?? 'task' });
  }
  closeMain(): void { this.main.set(null); }
  /** Seed the exact detail checked by Overview, even when it isn't on this sidebar page. */
  openDetail(detail: LeadDetail, destination?: LeadDestination): void {
    this.open('lead', { leadId: detail.id, destination });
    const previous = this.detailRecords().get(detail.id);
    if (!previous || previous.version <= detail.version)
      this.detailRecords.update(records => new Map(records).set(detail.id, detail));
  }
  /**
   * Entry points for other surfaces (notifications, links). A lead in another
   * project switches the sidebar to that project so its row is visible; the
   * queue spans projects, so a decision never switches.
   */
  async openLead(leadId: number, projectId?: number, destination?: LeadDestination): Promise<void> {
    if (projectId !== undefined && this.workspace.activeProject() !== 'all' && this.workspace.activeProject() !== String(projectId)) {
      const scope = this.scopeId();
      if (!scope || !await this.workspace.openLocation(scope, { projectId }, () => this.scopeId() === scope)) return;
    }
    this.open('lead', { leadId, destination: destination && { ...destination } });
  }
  openDecision(decisionId: number): void { this.open('queue', { key: `decision:${decisionId}` }); }
  /** What the main area shows for this scope, for “is the person looking at it” checks. */
  readonly viewing = computed(() => {
    const view = this.main();
    return this.enabled() && view && (view.kind === 'lead' || view.scopeId === this.scopeId()) ? view : null;
  });
  setFold(leadId: string, open: boolean): void {
    this.folds.update(folds => new Map([...folds].filter(([id]) => id !== leadId)).set(leadId, open));
    if (this.folds().size > 64) this.folds.update(folds => new Map([...folds].slice(-64)));
  }

  /** Reads the next closed page; the first page is read when the Closed view opens. */
  async loadMoreClosed(): Promise<void> {
    if (this.closedRead) return;
    if (this.closedError()) await this.reloadClosed();
    else if (this.closedCursor) await this.readClosed(this.closedCursor);
  }

  private async reloadClosed(): Promise<void> {
    const scope = this.scopeId(), generation = this.generation, closedGeneration = this.closedGeneration, reload = ++this.closedReload;
    if (!scope) return;
    while (this.closedRead) {
      await this.closedRead;
      if (!this.current(scope, generation) || closedGeneration !== this.closedGeneration || reload !== this.closedReload) return;
    }
    await this.readClosed(null, Math.max(leadPage, Math.min(100, this.closedLeads().length)));
  }

  private readClosed(cursor: string | null, limit = leadPage): Promise<void> {
    const scope = this.scopeId();
    if (!scope) return Promise.resolve();
    const generation = this.generation, closedGeneration = this.closedGeneration, projectId = this.projectFilter();
    this.closedLoading.set(true);
    const read = (async () => {
      const result = await callLead(this.bridge, 'leadsList', scope, { state: 'closed', limit, ...(cursor ? { cursor } : {}), ...(projectId !== null ? { projectId } : {}) });
      if (!this.current(scope, generation) || closedGeneration !== this.closedGeneration || !this.workspace.closed()) return;
      if (!result.ok) { this.closedError.set(result.error.message); return; }
      this.closedError.set(null);
      // Older engines may ignore the state filter.
      const items = result.value.items.filter(lead => lead.state === 'closed');
      this.closedRecords.update(previous => cursor ? mergeById(previous, items) : items);
      this.closedCursor = result.value.nextCursor;
      this.closedHasMore.set(!!result.value.nextCursor);
    })().finally(() => {
      if (this.closedRead === read) { this.closedRead = undefined; this.closedLoading.set(false); }
    });
    this.closedRead = read;
    return read;
  }

  async loadMore(): Promise<void> {
    if (!this.cursor || this.listRead) return;
    await this.readList(this.cursor);
  }

  private forProject(records: readonly LeadSummary[]): readonly LeadSummary[] {
    if (!this.enabled()) return [];
    const project = this.projectFilter();
    return project === null ? records : records.filter(lead => lead.projectId === project);
  }

  private invalidateRequests(): void {
    this.generation++;
    this.listRead = undefined; this.switchRead = undefined; this.detailReads.clear(); this.detailTickets.clear();
    this.detailErrors.set(new Map()); this.error.set(null); this.loading.set(false); this.loadingMore.set(false);
    this.moving.set(new Set()); this.rules.set(null);
    if (this.busy()) this.uncertain.set('The change to this lead could not be confirmed. Check its state before trying again.');
    this.busy.set(false);
    this.messageStates.update(states => new Map([...states].map(([id, state]) =>
      [id, state === 'sending' ? { error: 'Not confirmed. Check the agent before sending again.' } : state] as const)));
    this.creating.update(creation => creation?.error === null
      ? { ...creation, error: 'The machine did not confirm the new lead. Try again to check; it will not start twice.', uncertain: true }
      : creation);
  }

  private clearSnapshot(): void {
    this.snapshotScope = null;
    this.summaryRecords.set([]); this.closedRecords.set([]); this.detailRecords.set(new Map());
    this.cursor = null; this.hasMore.set(false); this.ownershipOverrides.set(new Map());
    this.lastMove.set(null); this.takenOver.set(new Map()); this.moveError.set(null); this.uncertain.set(null);
    this.messageStates.set(new Map()); this.creating.set(null); this.main.set(null);
    this.folds.set(new Map()); this.taskFolds.set(new Map()); this.sectionCollapsed.set(false);
  }

  /** A switcher can span projects without replacing the sidebar's filtered page. */
  private switchRead?: Promise<readonly LeadSummary[]>;
  switchTargets(): Promise<readonly LeadSummary[]> {
    const scope = this.scopeId(), generation = this.generation;
    if (!scope) return Promise.resolve([]);
    if (this.projectFilter() === null) return Promise.resolve(this.summaries().slice(0, leadPage));
    if (this.switchRead) return this.switchRead;
    const read = callLead(this.bridge, 'leadsList', scope, { limit: leadPage }).then(result =>
      result.ok && this.current(scope, generation)
        ? result.value.items.filter(lead => lead.state !== 'closed') : [],
    ).finally(() => { if (this.switchRead === read) this.switchRead = undefined; });
    this.switchRead = read;
    return read;
  }

  async reloadList(): Promise<void> {
    const scope = this.scopeId(), generation = this.generation, reload = ++this.listReload;
    if (!scope) return;
    while (this.listRead) {
      await this.listRead;
      if (!this.current(scope, generation) || reload !== this.listReload) return;
    }
    await this.readList(null, Math.max(leadPage, Math.min(100, this.forProject(this.summaryRecords()).length)));
  }

  /** One in-flight list read per generation; a newer scope/project discards it. */
  private readList(cursor: string | null, limit = leadPage): Promise<void> {
    const scope = this.scopeId();
    if (!scope) return Promise.resolve();
    const generation = this.generation, projectId = this.projectFilter();
    this.loading.set(true); this.loadingMore.set(!!cursor);
    const read = (async () => {
      const result = await callLead(this.bridge, 'leadsList', scope, { limit, ...(cursor ? { cursor } : {}), ...(projectId !== null ? { projectId } : {}) });
      if (!this.current(scope, generation)) return;
      if (!result.ok) { this.error.set(result.error.message); return; }
      this.error.set(null);
      const items = result.value.items.filter(lead => lead.state !== 'closed');
      this.summaryRecords.update(previous => cursor ? mergeById(previous, items) : items);
      this.cursor = result.value.nextCursor;
      this.hasMore.set(!!result.value.nextCursor);
    })().finally(() => {
      if (this.listRead === read) { this.listRead = undefined; if (this.current(scope, generation)) { this.loading.set(false); this.loadingMore.set(false); } }
    });
    this.listRead = read;
    return read;
  }

  private reloadDetails(changed?: readonly number[]): void {
    for (const id of this.visibleDetailIds()) if (!changed || changed.includes(id)) void this.loadDetail(id, true);
  }

  /** Coalesces duplicate detail reads; a reload after the read starts reads again. */
  loadDetail(leadId: number, force = false): Promise<void> {
    const scope = this.scopeId();
    if (!scope) return Promise.resolve();
    const existing = this.detailReads.get(leadId);
    if (existing && !force) return existing;
    const generation = this.generation, ticket = ++this.detailTicket;
    const latest = () => this.detailTickets.get(leadId) === ticket;
    this.detailTickets.set(leadId, ticket);
    const read = (async () => {
      if (existing) await existing;
      if (!this.current(scope, generation) || !latest() || !this.visibleDetailIds().includes(leadId)) return;
      const result = await callLead(this.bridge, 'leadsGet', scope, leadId);
      if (!this.current(scope, generation) || !latest()) return;
      if (!result.ok) { this.detailErrors.update(errors => new Map(errors).set(leadId, result.error.message)); return; }
      this.detailErrors.update(errors => { const next = new Map(errors); next.delete(leadId); return next; });
      if (!this.visibleDetailIds().includes(leadId)) return;
      const previous = this.detailRecords().get(leadId);
      if (previous && previous.version > result.value.version) return;
      this.detailRecords.update(details => new Map(details).set(leadId, result.value));
      this.summaryRecords.update(items => items.map(item => item.id === leadId && item.version <= result.value.version ? summaryOf(result.value) : item));
    })().finally(() => { if (latest()) { this.detailReads.delete(leadId); this.detailTickets.delete(leadId); } });
    this.detailReads.set(leadId, read);
    return read;
  }

  /** Creates a lead from WorkStart. The request ID survives a retry of the same draft. */
  async create(input: { readonly projectId: number; readonly repoId: number; readonly goal: string; readonly autonomy: LeadAutonomy; readonly taskPreset: LeadAgentPreset; readonly leadAgent: LeadInput<'leadsCreate'>['leadAgent'] }): Promise<LeadSummary | null> {
    const scope = this.scopeId();
    if (!scope || this.creating()?.error === null) return null;
    const key = JSON.stringify([input.projectId, input.repoId, input.goal, input.autonomy, input.taskPreset, input.leadAgent]);
    const previous = this.creating();
    const requestId = previous && key === this.creationKey ? previous.requestId : crypto.randomUUID();
    this.creationKey = key;
    this.creating.set({ requestId, error: null, uncertain: false });
    const generation = this.generation;
    const result = await callLead(this.bridge, 'leadsCreate', scope, { ...input, requestId });
    if (!this.current(scope, generation)) return null;
    if (!result.ok) {
      // The same request ID makes a retry idempotent even when the first try landed.
      this.creating.set({ requestId, error: outcomeUnknown(result.error) ? 'The machine did not confirm the new lead. Try again to check; it will not start twice.' : result.error.message, uncertain: outcomeUnknown(result.error) });
      return null;
    }
    this.creating.set(null);
    this.summaryRecords.update(items => mergeById(items, [result.value]));
    this.main.set({ kind: 'lead', scopeId: scope, leadId: result.value.id });
    return result.value;
  }
  discardCreation(): void { if (this.creating()?.error !== null) this.creating.set(null); }

  update(leadId: number, change: { readonly title?: string; readonly autonomy?: LeadAutonomy; readonly taskLimit?: number; readonly budgetUsd?: number | null }): Promise<boolean> {
    return this.editLead(leadId, 'leadsUpdate', base => ({ ...base, ...change }));
  }
  pause(leadId: number): Promise<boolean> { return this.editLead(leadId, 'leadsPause', base => base); }
  resume(leadId: number): Promise<boolean> { return this.editLead(leadId, 'leadsResume', base => base); }
  retry(leadId: number): Promise<boolean> { return this.editLead(leadId, 'leadsRetry', base => base); }
  /** Moves the lead to a new conversation; its plan, tasks, decisions and rules stay. */
  newConversation(leadId: number, leadAgent: LeadInput<'leadsNewConversation'>['leadAgent'], note: string): Promise<boolean> {
    const text = note.trim().slice(0, 4000);
    return this.editLead(leadId, 'leadsNewConversation', base => ({ ...base, leadAgent, ...(text ? { note: text } : {}) }));
  }
  close(leadId: number, openTasks: 'stop' | 'release', version: number): Promise<boolean> {
    const current = this.summaryRecords().find(item => item.id === leadId) ?? this.detailRecords().get(leadId);
    if (!current || current.version !== version) return Promise.resolve(false);
    return this.editLead(leadId, 'leadsClose', base => ({ ...base, openTasks }));
  }

  async previewClose(leadId: number): Promise<LeadResult<'leadsPreviewClose'> | null> {
    const scope = this.scopeId(), generation = this.generation;
    if (!scope) return null;
    const result = await callLead(this.bridge, 'leadsPreviewClose', scope, leadId);
    if (!this.current(scope, generation)) return null;
    if (!result.ok) { this.error.set(result.error.message); return null; }
    return result.value;
  }

  private async editLead<K extends 'leadsUpdate' | 'leadsPause' | 'leadsResume' | 'leadsRetry' | 'leadsNewConversation' | 'leadsClose'>(
    leadId: number, operation: K, input: (base: { readonly leadId: number; readonly expectedVersion: number; readonly requestId: string }) => LeadInput<K>,
  ): Promise<boolean> {
    const scope = this.scopeId(), lead = this.summaryRecords().find(item => item.id === leadId) ?? this.detailRecords().get(leadId);
    if (!scope || !lead || this.busy() || this.uncertain()) return false;
    const generation = this.generation;
    this.busy.set(true); this.error.set(null);
    try {
      const result: BackendResult<LeadResult<K>> = await callLead(this.bridge, operation, scope, input({ leadId, expectedVersion: lead.version, requestId: crypto.randomUUID() }));
      if (!this.current(scope, generation)) return false;
      if (!result.ok) {
        if (outcomeUnknown(result.error)) this.uncertain.set('The change to this lead could not be confirmed. Check its state before trying again.');
        else this.error.set(result.error.message);
        return false;
      }
      // Every lead edit operation replies with the updated summary.
      const summary = result.value as LeadSummary;
      this.summaryRecords.update(items => operation === 'leadsClose' ? items.filter(item => item.id !== leadId) : items.map(item => item.id === leadId ? summary : item));
      if (operation === 'leadsClose' && this.selectedLeadId() === leadId) this.main.set(null);
      void this.loadDetail(leadId, true);
      return true;
    } finally { if (this.current(scope, generation)) this.busy.set(false); }
  }

  /** Reconciles after an unknown outcome by reading durable state, then allows new mutations. */
  async reconcile(): Promise<void> {
    const scope = this.scopeId(), generation = this.generation;
    if (!scope) return;
    await this.reloadList();
    if (!this.current(scope, generation) || this.error()) return;
    this.reloadDetails();
    this.uncertain.set(null);
  }

  /** Take over: only a confirmed release puts the task in your list. */
  releaseTask(taskId: number, titles: { readonly task: string; readonly lead: string }, expectedLead?: number): Promise<boolean> {
    return this.move(taskId, 'release', expectedLead ?? null, titles);
  }
  /** Give to a lead, or Undo a takeover while the ownership version is unchanged. */
  adoptTask(taskId: number, leadId: number, titles: { readonly task: string; readonly lead: string }): Promise<boolean> {
    return this.move(taskId, 'adopt', leadId, titles);
  }

  private async move(taskId: number, kind: 'release' | 'adopt', leadId: number | null, titles: { readonly task: string; readonly lead: string }): Promise<boolean> {
    const scope = this.scopeId(), key = String(taskId);
    if (!scope || this.moving().has(taskId)) return false;
    const previous = this.actionOwner(taskId, kind === 'release' ? leadId ?? undefined : undefined) ?? null;
    const expectedOwnershipVersion = previous?.version ?? this.ownershipVersion(taskId);
    if (kind === 'release' && !previous) return false;
    const generation = this.generation;
    this.moving.update(ids => new Set(ids).add(taskId)); this.moveError.set(null);
    try {
      const requestId = crypto.randomUUID();
      const result = kind === 'release'
        ? await callLead(this.bridge, 'leadsReleaseTask', scope, { taskId, expectedOwnershipVersion, requestId })
        : await callLead(this.bridge, 'leadsAdoptTask', scope, { taskId, leadId: leadId!, expectedOwnershipVersion, requestId });
      if (!this.current(scope, generation)) return false;
      if (!result.ok) {
        this.moveError.set(outcomeUnknown(result.error)
          ? 'The move could not be confirmed. The sidebar shows the last known owner until the machine reports it.'
          : result.error.message);
        if (outcomeUnknown(result.error)) void this.workspace.refresh();
        return false;
      }
      const receipt = result.value;
      this.ownershipOverrides.update(overrides => {
        const next = new Map(overrides);
        next.delete(key);
        next.set(key, { leadId: receipt.ownerOrchestratorId, version: receipt.ownershipVersion });
        return new Map([...next].slice(-100));
      });
      this.lastMove.set({ taskId, kind, receipt, previous, taskTitle: titles.task, leadTitle: titles.lead });
      this.takenOver.update(taken => {
        const next = new Map(taken); next.delete(taskId);
        if (kind === 'release' && previous) next.set(taskId, { leadId: previous.leadId, leadTitle: titles.lead });
        return new Map([...next].slice(-50));
      });
      return true;
    } finally {
      if (this.current(scope, generation)) this.moving.update(ids => { const next = new Set(ids); next.delete(taskId); return next; });
    }
  }

  /** Undo is the inverse move only while nothing changed the task's ownership since. */
  canUndo(move: OwnershipMove): boolean {
    return this.ownershipVersion(move.taskId) === move.receipt.ownershipVersion && !this.moving().has(move.taskId);
  }

  async messageAgent(taskId: number, text: string, leadId?: number): Promise<boolean> {
    return this.agentAction(taskId, 'leadsMessageAgent', text, leadId);
  }
  async stopAgent(taskId: number, leadId?: number): Promise<boolean> { return this.agentAction(taskId, 'leadsStopAgent', undefined, leadId); }

  /** A plan may include a task off the sidebar's current page. Never use a
   * cached plan to override newer ownership reported by the task itself. */
  private actionOwner(taskId: number, leadId?: number): TaskOwner | undefined {
    const key = String(taskId), owner = this.owners().get(key);
    if (leadId === undefined) return owner;
    if (owner) return owner.leadId === leadId ? owner : undefined;
    if (this.workspace.taskRecord(taskId) || this.ownershipOverrides().has(key)) return undefined;
    const entry = this.details().get(leadId)?.entries.find(item => item.taskId === taskId && item.stage !== 'released');
    return entry ? { leadId, version: entry.ownershipVersion } : undefined;
  }

  private async agentAction(taskId: number, operation: 'leadsMessageAgent' | 'leadsStopAgent', text?: string, leadId?: number): Promise<boolean> {
    const scope = this.scopeId(), key = String(taskId);
    const owner = this.actionOwner(taskId, leadId);
    if (!scope || !owner || this.moving().has(taskId) || this.messageStates().get(key) === 'sending') return false;
    const generation = this.generation, requestId = crypto.randomUUID();
    this.messageStates.update(states => new Map(states).set(key, 'sending'));
    const target = { taskId, expectedOwnershipVersion: owner.version, requestId };
    const result = operation === 'leadsMessageAgent'
      ? await callLead(this.bridge, operation, scope, { ...target, text: text ?? '' })
      : await callLead(this.bridge, operation, scope, target);
    if (!this.current(scope, generation)) return false;
    this.messageStates.update(states => {
      const next = new Map(states);
      if (result.ok) next.delete(key);
      else next.set(key, { error: outcomeUnknown(result.error) ? 'Not confirmed. Check the agent before sending again.' : result.error.message });
      return next;
    });
    return result.ok;
  }

  async loadRules(leadId: number): Promise<void> {
    const scope = this.scopeId(), generation = this.generation;
    if (!scope) return;
    this.rules.set({ leadId, items: this.rules()?.leadId === leadId ? this.rules()!.items : [], loading: true, error: null });
    const result = await callLead(this.bridge, 'leadsRules', scope, leadId);
    if (!this.current(scope, generation) || this.rules()?.leadId !== leadId) return;
    this.rules.set(result.ok ? { leadId, items: result.value, loading: false, error: null } : { leadId, items: this.rules()!.items, loading: false, error: result.error.message });
  }
  async revokeRule(leadId: number, ruleId: number): Promise<void> {
    const scope = this.scopeId(), generation = this.generation;
    if (!scope) return;
    const result = await callLead(this.bridge, 'leadsRevokeRule', scope, { leadId, ruleId });
    if (!this.current(scope, generation)) return;
    if (!result.ok) { const rules = this.rules(); if (rules?.leadId === leadId) this.rules.set({ ...rules, error: result.error.message }); }
    await this.loadRules(leadId);
  }

  private current(scope: string, generation: number): boolean {
    return !this.disposed && generation === this.generation && this.scopeId() === scope && this.backend.state().scope?.id === scope
      && this.requestEpoch === this.workspace.navigationEpoch() && this.requestProject === this.projectFilter();
  }
}

function mergeById<T extends { readonly id: number }>(previous: readonly T[], next: readonly T[]): readonly T[] {
  const replaced = new Map(next.map(item => [item.id, item]));
  const kept = previous.map(item => replaced.get(item.id) ?? item);
  const known = new Set(previous.map(item => item.id));
  return [...kept, ...next.filter(item => !known.has(item.id))];
}

function summaryOf(detail: LeadDetail): LeadSummary {
  const { id, projectId, repoId, title, autonomy, sessionId, checkoutWorkspaceId, state, health, goalState, goalCompletedAt, thinking, pendingUpdates, startupPending, openDecisions, working, ready, done, total, unread, caption, version, createdAt, updatedAt } = detail;
  return { id, projectId, repoId, title, autonomy, sessionId, checkoutWorkspaceId, state, health, goalState, goalCompletedAt, openDecisions, working, ready, done, total, unread, caption, version, createdAt, updatedAt,
    ...(thinking !== undefined ? { thinking } : {}), ...(pendingUpdates !== undefined ? { pendingUpdates } : {}),
    ...(startupPending !== undefined ? { startupPending } : {}) };
}


