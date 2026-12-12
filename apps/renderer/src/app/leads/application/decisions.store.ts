import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { LeadBrief, LeadDecision } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { WorkspaceStore } from '../../workspace/workspace.store';
import type { Decision, DecisionAnswerDraft, DecisionLifecycle, DecisionSettledAnswer } from '../decisions/decision.models';
import { settleDraft } from '../decisions/needs-you';
import { LeadsStore } from './leads.store';
import { callLead, outcomeUnknown } from './leads-client';
import { answerChoice, decisionView, isLeadHealthAlert, settledAnswer } from './lead-views';

/** The open queue is read in pages; Needs you shows three and the queue walks them all. */
const decisionPage = 50;
const briefCacheLimit = 24;
const lifecycleLimit = 64;

/** A list snapshot and a focused read can finish after an answer receipt.
 * Preserve the newest version and never regress a settled decision to open. */
function latestDecision(previous: LeadDecision | undefined, incoming: LeadDecision): LeadDecision {
  if (!previous) return incoming;
  if (previous.version > incoming.version) return previous;
  if (previous.state === 'answered' || previous.state === 'withdrawn') {
    if (incoming.state === 'open' || incoming.state === 'drafting') return previous;
    if (previous.version === incoming.version && previous.delivery === 'acted') return previous;
  }
  return incoming;
}

interface PendingAnswer {
  readonly requestId: string;
  readonly fingerprint: string;
  readonly answer: DecisionSettledAnswer;
}

/**
 * Per-window owner of the decision queue and each decision's answer lifecycle
 * (draft → saving → sent → acted, or error / conflict / withdrawn). Answers are
 * versioned; a retry of the same draft reuses its request ID so it can never be
 * recorded twice, and an unknown outcome is reconciled from `decisionsGet`.
 */
@Injectable()
export class DecisionsStore {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly backend = inject(BackendClientService);
  private readonly workspace = inject(WorkspaceStore);
  private readonly leads = inject(LeadsStore);

  private readonly records = signal<readonly LeadDecision[]>([]);
  /** Open decisions, oldest first. Answered ones leave the queue once the server says so. */
  readonly open = computed(() => this.records().filter(decision => decision.state === 'open' && !isLeadHealthAlert(decision)));
  /** Older engines included one open health card in the lead's decision count. */
  private readonly healthAlertLeads = computed(() => new Set(this.records()
    .filter(decision => decision.state === 'open' && isLeadHealthAlert(decision))
    .map(decision => decision.leadId)));
  visibleCount(leadId: number, reported: number): number {
    return this.healthAlertLeads().has(leadId) ? Math.max(0, reported - 1) : reported;
  }
  readonly hasMore = signal(false);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  private cursor: string | null = null;
  private generation = 0;
  private listRead?: Promise<void>;

  /** Decisions shown outside the open page (answered inline cards, the current queue item). */
  private readonly extra = signal<ReadonlyMap<number, LeadDecision>>(new Map());
  private readonly briefRecords = signal<ReadonlyMap<number, LeadBrief>>(new Map());
  private readonly briefReads = new Map<number, Promise<void>>();
  private readonly lifecycleRecords = signal<ReadonlyMap<number, DecisionLifecycle>>(new Map());
  readonly lifecycles = this.lifecycleRecords.asReadonly();
  private readonly pending = new Map<number, PendingAnswer>();
  private disposed = false;

  constructor() {
    effect(() => {
      const scope = this.leads.scopeId();
      untracked(() => this.reset(scope));
    });
    let seen: { scope: string; revision: number } | null = null;
    effect(() => {
      const revision = this.workspace.leadsRevision(), scope = this.leads.scopeId();
      if (scope === null || revision === null) return;
      const previous = seen;
      seen = { scope, revision };
      if (previous?.scope !== scope || previous.revision === revision) return;
      untracked(() => { const delta=this.workspace.leadChanges?.(); if (delta?.from!==previous.revision || delta.decisions) void this.reload(); });
    });
    inject(DestroyRef).onDestroy(() => { this.disposed = true; this.generation++; });
  }

  /** The full record for one decision, from the open page or the side cache. */
  record(decisionId: number): LeadDecision | null {
    return this.records().find(decision => decision.id === decisionId) ?? this.extra().get(decisionId) ?? null;
  }
  brief(briefId: number | null): LeadBrief | null { return briefId === null ? null : this.briefRecords().get(briefId) ?? null; }

  /** The card's view model for one decision; task titles resolve from the loaded task window. */
  view(decisionId: number): Decision | null {
    const record = this.record(decisionId);
    if (!record || isLeadHealthAlert(record)) return null;
    const brief = this.brief(record.briefId), projects = this.workspace.projects();
    const source = record.taskId === null ? '' : this.workspace.tasks().find(task => task.id === String(record.taskId))?.title ?? '';
    // Same inputs, same object: cards and the queue keep their state and timers across unrelated updates.
    const cached = this.views.get(decisionId);
    if (cached && cached.record === record && cached.brief === brief && cached.source === source && cached.projects === projects) return cached.view;
    const view = decisionView(record, brief, this.workspace.tasks(), projects);
    this.views.delete(decisionId);
    this.views.set(decisionId, { record, brief, source, projects, view });
    if (this.views.size > lifecycleLimit) this.views.delete(this.views.keys().next().value!);
    return view;
  }
  private readonly views = new Map<number, { readonly record: LeadDecision; readonly brief: LeadBrief | null; readonly source: string; readonly projects: unknown; readonly view: Decision }>();

  async loadMore(): Promise<void> { if (this.cursor && !this.listRead) await this.readPage(this.cursor); }

  private reset(scope: string | null): void {
    this.generation++;
    this.records.set([]); this.extra.set(new Map()); this.briefRecords.set(new Map()); this.briefReads.clear(); this.views.clear();
    this.lifecycleRecords.set(new Map()); this.pending.clear(); this.cursor = null; this.listRead = undefined;
    this.hasMore.set(false); this.error.set(null); this.loading.set(false);
    if (scope) void this.readPage(null);
  }

  private async reload(): Promise<void> {
    if (this.listRead) await this.listRead;
    const before = new Map(this.open().map(decision => [decision.id, decision]));
    await this.readPage(null, Math.max(decisionPage, Math.min(100, this.records().length)));
    // A decision that left the open page without our answer settled elsewhere or was withdrawn.
    for (const [id] of before) if (!this.open().some(decision => decision.id === id)) void this.refreshOne(id);
    for (const id of this.extra().keys()) void this.refreshOne(id);
  }

  private readPage(cursor: string | null, limit = decisionPage): Promise<void> {
    const scope = this.leads.scopeId();
    if (!scope) return Promise.resolve();
    const generation = this.generation;
    this.loading.set(true);
    const read = (async () => {
      const result = await callLead(this.bridge, 'decisionsList', scope, { limit, ...(cursor ? { cursor } : {}) });
      if (!this.current(scope, generation)) return;
      if (!result.ok) { this.error.set(result.error.message); return; }
      this.error.set(null);
      const knownDecisions = new Map(this.extra());
      for (const decision of this.records()) knownDecisions.set(decision.id, decision);
      const page = result.value.items.map(item => latestDecision(knownDecisions.get(item.id), item))
        .filter(item => item.state === 'open');
      this.records.update(previous => {
        if (!cursor) return page;
        const known = new Set(previous.map(item => item.id));
        return [...previous, ...page.filter(item => !known.has(item.id))];
      });
      this.cursor = result.value.nextCursor; this.hasMore.set(!!result.value.nextCursor);
      for (const decision of page) this.observe(decision);
    })().finally(() => {
      if (this.listRead === read) { this.listRead = undefined; if (this.current(scope, generation)) this.loading.set(false); }
    });
    this.listRead = read;
    return read;
  }

  /** Reads one decision (with its brief) for a focused card; coalesced by the brief cache. */
  async load(decisionId: number): Promise<boolean> {
    const ok = await this.refreshOne(decisionId);
    const record = this.record(decisionId);
    if (record?.briefId != null) await this.loadBrief(record.briefId);
    return ok;
  }

  private async refreshOne(decisionId: number): Promise<boolean> {
    const scope = this.leads.scopeId(), generation = this.generation;
    if (!scope) return false;
    const result = await callLead(this.bridge, 'decisionsGet', scope, decisionId);
    if (!this.current(scope, generation)) return false;
    if (!result.ok) return false;
    if (latestDecision(this.record(decisionId) ?? undefined, result.value) !== result.value) return true;
    this.remember(result.value);
    this.observe(result.value);
    return true;
  }

  private remember(decision: LeadDecision): void {
    const inPage = this.records().some(item => item.id === decision.id);
    if (inPage) this.records.update(items => decision.state === 'open' ? items.map(item => item.id === decision.id && item.version <= decision.version ? decision : item) : items.filter(item => item.id !== decision.id));
    this.extra.update(extra => {
      const next = new Map(extra);
      next.delete(decision.id);
      next.set(decision.id, decision);
      return new Map([...next].slice(-lifecycleLimit));
    });
  }

  async loadBrief(briefId: number): Promise<void> {
    const scope = this.leads.scopeId();
    if (!scope || this.briefRecords().has(briefId)) return;
    const existing = this.briefReads.get(briefId);
    if (existing) return existing;
    const generation = this.generation;
    const read = (async () => {
      const result = await callLead(this.bridge, 'briefsGet', scope, briefId);
      if (!this.current(scope, generation) || !result.ok) return;
      this.briefRecords.update(briefs => {
        const next = new Map(briefs); next.delete(briefId); next.set(briefId, result.value);
        return new Map([...next].slice(-briefCacheLimit));
      });
    })().finally(() => this.briefReads.delete(briefId));
    this.briefReads.set(briefId, read);
    return read;
  }

  /** Server facts move the lifecycle forward; local saving/error states are kept until settled. */
  private observe(decision: LeadDecision): void {
    const local = this.lifecycleRecords().get(decision.id), mine = this.pending.get(decision.id);
    let next: DecisionLifecycle | null = null;
    if (decision.state === 'withdrawn') next = { phase: 'withdrawn', withdrawnReason: decision.withdrawReason ?? undefined };
    else if (decision.state === 'answered' && decision.answer) {
      const recorded = settledAnswer(decision);
      if (mine && local?.phase !== 'conflict' && (local?.phase === 'saving' || local?.phase === 'sent' || local?.phase === 'acted' || local?.phase === 'error'))
        next = mine.answer.label === recorded.label
          ? { phase: decision.delivery === 'acted' ? 'acted' : 'sent', answer: recorded, ...(decision.delivery === 'acted' && decision.answeredAt ? { actedAt: Date.parse(decision.answeredAt) } : {}) }
          : { phase: 'conflict', conflict: recorded };
      else if (local?.phase === 'conflict') next = local;
      else if (local) next = { phase: decision.delivery === 'acted' ? 'acted' : 'sent', answer: recorded };
    }
    if (!next) return;
    if (next.phase !== 'saving') this.pending.delete(decision.id);
    this.setLifecycle(decision.id, next);
  }

  /** Sends an answer at the decision's current version. */
  async answer(decisionId: number, draft: DecisionAnswerDraft, expectedVersion: number): Promise<void> {
    const scope = this.leads.scopeId(), decision = this.record(decisionId), generation = this.generation;
    const phase = this.lifecycleRecords().get(decisionId)?.phase;
    if (!scope || !decision || decision.state !== 'open' || expectedVersion !== decision.version ||
      (phase && phase !== 'draft' && phase !== 'error')) return;
    const view = this.view(decisionId);
    if (!view) return;
    const answer = settleDraft(view, draft), choice = answerChoice(view, draft);
    const fingerprint = JSON.stringify([decision.version, choice, draft.note, draft.delegated, draft.remember]);
    const previous = this.pending.get(decisionId);
    // Retrying the same draft reuses its request ID; a different draft is a new request.
    const requestId = previous?.fingerprint === fingerprint ? previous.requestId : crypto.randomUUID();
    this.pending.set(decisionId, { requestId, fingerprint, answer });
    this.setLifecycle(decisionId, { phase: 'saving', answer });
    const result = await callLead(this.bridge, 'decisionsAnswer', scope, {
      decisionId, expectedVersion: decision.version, requestId,
      choice, note: draft.note, delegated: draft.delegated, remember: draft.remember,
    });
    if (!this.current(scope, generation) || this.pending.get(decisionId)?.requestId !== requestId) return;
    if (!result.ok) {
      if (outcomeUnknown(result.error)) {
        await this.refreshOne(decisionId);
        if (!this.current(scope, generation) || this.pending.get(decisionId)?.requestId !== requestId) return;
      }
      this.setLifecycle(decisionId, { phase: 'error', answer, error: outcomeUnknown(result.error) ? 'Not confirmed. Try again; it will not be sent twice.' : result.error.message });
      return;
    }
    const recorded = latestDecision(this.record(decisionId) ?? undefined, result.value.decision);
    this.remember(recorded);
    if (recorded.state === 'open') {
      this.pending.delete(decisionId);
      this.setLifecycle(decisionId, { phase: 'error', error: 'The request changed. Review the current decision.' });
      return;
    }
    if (result.value.status === 'conflict') {
      this.pending.delete(decisionId);
      this.setLifecycle(decisionId, recorded.state === 'withdrawn'
        ? { phase: 'withdrawn', withdrawnReason: recorded.withdrawReason ?? undefined }
        : { phase: 'conflict', conflict: settledAnswer(recorded) });
      return;
    }
    this.pending.delete(decisionId);
    this.setLifecycle(decisionId, { phase: recorded.delivery === 'acted' ? 'acted' : 'sent', answer });
  }

  private setLifecycle(decisionId: number, lifecycle: DecisionLifecycle): void {
    this.lifecycleRecords.update(records => {
      const next = new Map(records); next.delete(decisionId); next.set(decisionId, lifecycle);
      return new Map([...next].slice(-lifecycleLimit));
    });
  }

  private current(scope: string, generation: number): boolean {
    return !this.disposed && generation === this.generation && this.leads.scopeId() === scope && this.backend.state().scope?.id === scope;
  }
}
