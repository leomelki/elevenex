import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, effect, inject, untracked } from '@angular/core';
import { LEAD_NOTICE_LIMIT, type LeadAttentionNotice, type LeadDecision, type LeadSummary } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { WindowVisibilityService } from '../../shell/window-visibility.service';
import { DecisionsStore } from './decisions.store';
import { LeadsStore } from './leads.store';
import { LeadsWorkspace } from './leads-workspace';

const memoryLimit = 500;

interface ScopeBaseline {
  readonly scopeId: string;
  /** Decisions present in the first successful read; never news. */
  decisions: Set<number> | null;
  /** Newest `createdAt` in that read (backend clock): an older decision appearing later is a page shift, not news. */
  newestDecision: string;
  /** Last health seen per lead; a transition from ok is news. */
  health: Map<number, LeadSummary['health']> | null;
  newestLead: string;
  readonly notified: Set<string>;
}

/**
 * Reports newly observed decisions and lead failures to the desktop's system
 * notifications (plan §4.14) and routes a clicked notification back into the
 * workspace. Derived only from the stores' authoritative pages: the first read
 * of a scope is a baseline (no flood of history), and the desktop dedupes across
 * windows and coalesces per lead. Nothing is reported for what this window shows
 * while it has focus. One instance per connected workspace.
 */
@Injectable()
export class LeadNotifier {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly document = inject(DOCUMENT);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly leads = inject(LeadsStore);
  private readonly decisions = inject(DecisionsStore);
  private readonly workspace = inject(LeadsWorkspace);
  private baseline: ScopeBaseline | null = null;

  constructor() {
    if (!this.bridge.notifyLeadAttention) return;
    effect(() => {
      const scopeId = this.leads.scopeId();
      const open = this.decisions.open(), decisionsSettled = !this.decisions.loading() && this.decisions.error() === null;
      const summaries = this.leads.summaries(), leadsSettled = !this.leads.loading() && this.leads.error() === null;
      untracked(() => this.observe(scopeId, open, decisionsSettled, summaries, leadsSettled));
    });
    const stop = this.bridge.onLeadNotificationActivated?.(activation => {
      if (activation.scopeId !== this.leads.scopeId()) return;
      const target = activation.target;
      if (target.kind === 'decision') this.leads.openDecision(target.decisionId);
      else this.leads.openLead(target.leadId, this.leads.summaries().find(lead => lead.id === target.leadId)?.projectId);
    });
    inject(DestroyRef).onDestroy(() => { stop?.(); this.baseline = null; });
  }

  private observe(scopeId: string | null, open: readonly LeadDecision[], decisionsSettled: boolean, summaries: readonly LeadSummary[], leadsSettled: boolean): void {
    if (!scopeId) { this.baseline = null; return; }
    if (this.baseline?.scopeId !== scopeId) this.baseline = { scopeId, decisions: null, newestDecision: '', health: null, newestLead: '', notified: new Set() };
    const baseline = this.baseline, notices: LeadAttentionNotice[] = [];

    if (baseline.decisions === null) {
      if (decisionsSettled) {
        baseline.decisions = new Set(open.map(decision => decision.id));
        baseline.newestDecision = newest(open.map(decision => decision.createdAt));
      }
    } else {
      for (const decision of open) {
        const key = `decision:${decision.id}`;
        if (baseline.decisions.has(decision.id) || baseline.notified.has(key) || decision.createdAt < baseline.newestDecision) continue;
        remember(baseline.notified, key);
        if (!this.viewingDecision(decision)) notices.push({ kind: 'decision', decisionId: decision.id, leadId: decision.leadId, leadTitle: decision.leadTitle, question: decision.question });
      }
    }

    if (baseline.health === null) {
      if (leadsSettled) {
        baseline.health = new Map(summaries.map(lead => [lead.id, lead.health]));
        baseline.newestLead = newest(summaries.map(lead => lead.updatedAt));
      }
    } else {
      for (const lead of summaries) {
        const previous = baseline.health.get(lead.id);
        baseline.health.set(lead.id, lead.health);
        if (lead.health === 'ok' || lead.state === 'closed') continue;
        // Known leads are news on a transition from ok; newly loaded ones only if they changed since the baseline.
        const fresh = previous === undefined ? lead.updatedAt > baseline.newestLead : previous === 'ok';
        if (!fresh || this.viewingLead(lead.id)) continue;
        notices.push({ kind: 'lead', leadId: lead.id, leadTitle: lead.title, health: lead.health, ...(lead.pendingUpdates ? { pendingUpdates: lead.pendingUpdates } : {}) });
      }
      while (baseline.health.size > memoryLimit) baseline.health.delete(baseline.health.keys().next().value!);
    }

    if (notices.length) void this.bridge.notifyLeadAttention!(scopeId, notices.slice(0, LEAD_NOTICE_LIMIT)).catch(() => undefined);
  }

  /** Only a focused, visible window can be looking at something. */
  private focused(): boolean {
    return !this.visibility.hidden() && this.document.hasFocus();
  }

  private viewingDecision(decision: LeadDecision): boolean {
    if (!this.focused()) return false;
    const view = this.leads.viewing();
    if (view?.kind === 'lead') return view.leadId === decision.leadId;
    if (view?.kind !== 'queue') return false;
    const key = view.key ?? this.workspace.needsYou()[0]?.key ?? null;
    return key === `decision:${decision.id}`;
  }

  private viewingLead(leadId: number): boolean {
    if (!this.focused()) return false;
    const view = this.leads.viewing();
    return view?.kind === 'lead' ? view.leadId === leadId : view?.kind === 'queue' && view.key === `stuck:${leadId}`;
  }
}

function newest(values: readonly string[]): string {
  return values.reduce((latest, value) => value > latest ? value : latest, '');
}

function remember(set: Set<string>, key: string): void {
  set.add(key);
  while (set.size > memoryLimit) set.delete(set.values().next().value!);
}
