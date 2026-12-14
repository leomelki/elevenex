import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, effect, inject, untracked } from '@angular/core';
import { LEAD_NOTICE_LIMIT, type LeadDecisionNotice, type LeadDecision } from '@elevenex/shared';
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
  readonly notified: Set<string>;
}

/**
 * Reports newly observed decisions to the desktop's system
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
      untracked(() => this.observe(scopeId, open, decisionsSettled));
    });
    const stop = this.bridge.onLeadNotificationActivated?.(activation => {
      if (activation.scopeId !== this.leads.scopeId()) return;
      const target = activation.target;
      if (target.kind === 'decision') this.leads.openDecision(target.decisionId);
      else this.leads.openLead(target.leadId, this.leads.summaries().find(lead => lead.id === target.leadId)?.projectId);
    });
    inject(DestroyRef).onDestroy(() => { stop?.(); this.baseline = null; });
  }

  private observe(scopeId: string | null, open: readonly LeadDecision[], decisionsSettled: boolean): void {
    if (!scopeId) { this.baseline = null; return; }
    if (this.baseline?.scopeId !== scopeId) this.baseline = { scopeId, decisions: null, newestDecision: '', notified: new Set() };
    const baseline = this.baseline, notices: LeadDecisionNotice[] = [];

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

    if (notices.length) void this.bridge.notifyLeadAttention!(scopeId, notices.slice(0, LEAD_NOTICE_LIMIT)).catch(() => undefined);
  }

  /** Only a focused, visible window can be looking at something. */
  private focused(): boolean {
    return !this.visibility.hidden() && this.document.hasFocus();
  }

  private viewingDecision(decision: LeadDecision): boolean {
    if (!this.focused() || this.workspace.overviewOpen()) return false;
    const view = this.leads.viewing();
    if (view?.kind === 'lead') return view.leadId === decision.leadId;
    if (view?.kind !== 'queue') return false;
    const key = view.key ?? this.workspace.needsYou()[0]?.key ?? null;
    return key === `decision:${decision.id}`;
  }
}

function newest(values: readonly string[]): string {
  return values.reduce((latest, value) => value > latest ? value : latest, '');
}

function remember(set: Set<string>, key: string): void {
  set.add(key);
  while (set.size > memoryLimit) set.delete(set.values().next().value!);
}
