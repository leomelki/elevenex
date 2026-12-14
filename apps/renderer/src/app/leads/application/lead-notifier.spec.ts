import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeadAttentionNotice, LeadDecision, LeadNotificationActivation, LeadSummary } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { WindowVisibilityService } from '../../shell/window-visibility.service';
import type { NeedsYouItem } from '../decisions/needs-you';
import { DecisionsStore } from './decisions.store';
import { LeadNotifier } from './lead-notifier';
import { LeadsStore, type LeadsMainView } from './leads.store';
import { LeadsWorkspace } from './leads-workspace';

const decision = (id: number, createdAt: string, leadId = 3): LeadDecision => ({
  id, leadId, leadTitle: 'Checkout revamp', projectId: 1, entryId: null, taskId: null, sourceSessionId: null, kind: 'question',
  question: `Question ${id}?`, options: [], state: 'open', briefId: null, version: 1, escalatedBy: 'lead', withdrawReason: null,
  answer: null, delivery: 'pending', createdAt, answeredAt: null,
});
const lead = (id: number, health: LeadSummary['health'], updatedAt = '2026-12-07T10:00:00Z'): LeadSummary => ({
  id, projectId: 2, repoId: 1, title: `Lead ${id}`, autonomy: 'auto', sessionId: null, checkoutWorkspaceId: null, state: 'active', health,
  goalState: 'working', openDecisions: 0, working: 0, ready: 0, done: 0, total: 0, unread: false, caption: '', version: 1,
  createdAt: '2026-12-07T09:00:00Z', updatedAt, pendingUpdates: 2,
});

describe('LeadNotifier', () => {
  const scopeId = signal<string | null>('scope');
  const open = signal<readonly LeadDecision[]>([]);
  const decisionsLoading = signal(true);
  const summaries = signal<readonly LeadSummary[]>([]);
  const leadsLoading = signal(true);
  const viewing = signal<LeadsMainView | null>(null);
  const needsYou = signal<readonly NeedsYouItem[]>([]);
  const hidden = signal(false);
  const overviewOpen = signal(false);
  const reported: { scope: string; notices: readonly LeadAttentionNotice[] }[] = [];
  let activate: ((activation: LeadNotificationActivation) => void) | undefined;
  const leadsStore = {
    scopeId, summaries, loading: leadsLoading, error: signal<string | null>(null), viewing,
    openDecision: vi.fn(), openLead: vi.fn(),
  };
  let hasFocus = true;

  beforeEach(() => {
    scopeId.set('scope'); open.set([]); decisionsLoading.set(true); summaries.set([]); leadsLoading.set(true);
    viewing.set(null); needsYou.set([]); hidden.set(false); overviewOpen.set(false); reported.length = 0; hasFocus = true;
    leadsStore.openDecision.mockReset(); leadsStore.openLead.mockReset();
    vi.spyOn(document, 'hasFocus').mockImplementation(() => hasFocus);
    TestBed.configureTestingModule({
      providers: [
        LeadNotifier,
        { provide: ELEVENEX_BRIDGE, useValue: {
          notifyLeadAttention: async (scope: string, notices: readonly LeadAttentionNotice[]) => { reported.push({ scope, notices }); },
          onLeadNotificationActivated: (listener: (activation: LeadNotificationActivation) => void) => { activate = listener; return () => { activate = undefined; }; },
        } },
        { provide: WindowVisibilityService, useValue: { hidden } },
        { provide: LeadsStore, useValue: leadsStore },
        { provide: DecisionsStore, useValue: { open, loading: decisionsLoading, error: signal<string | null>(null) } },
        { provide: LeadsWorkspace, useValue: { needsYou, overviewOpen } },
      ],
    });
    TestBed.inject(LeadNotifier);
    TestBed.tick();
  });
  afterEach(() => { vi.restoreAllMocks(); TestBed.resetTestingModule(); });

  const settle = () => { decisionsLoading.set(false); leadsLoading.set(false); TestBed.tick(); };

  it('treats the first read as history and reports only what arrives after it', () => {
    open.set([decision(1, '2026-12-07T10:00:00Z'), decision(2, '2026-12-07T10:05:00Z')]);
    summaries.set([lead(5, 'stuck')]);
    settle();
    expect(reported).toEqual([]);
    open.set([...open(), decision(3, '2026-12-07T10:06:00Z')]);
    TestBed.tick();
    expect(reported).toEqual([{ scope: 'scope', notices: [{ kind: 'decision', decisionId: 3, leadId: 3, leadTitle: 'Checkout revamp', question: 'Question 3?' }] }]);
    // Re-reads never repeat it; an older decision appearing after a page shift isn't news.
    open.set([...open(), decision(0, '2026-12-07T09:00:00Z')]);
    TestBed.tick();
    expect(reported).toHaveLength(1);
  });

  it('keeps lead health changes out of desktop notifications', () => {
    summaries.set([lead(5, 'ok')]);
    settle();
    summaries.set([lead(5, 'stuck')]);
    TestBed.tick();
    summaries.set([lead(5, 'failed', '2026-12-07T10:01:00Z')]);
    TestBed.tick();
    expect(reported).toEqual([]);
  });

  it('stays quiet about what the focused window shows, but not when it is in the background', () => {
    settle();
    viewing.set({ kind: 'queue', scopeId: 'scope', key: 'decision:4' });
    open.set([decision(4, '2026-12-07T10:06:00Z')]);
    TestBed.tick();
    expect(reported).toEqual([]);
    viewing.set({ kind: 'lead', scopeId: 'scope', leadId: 3 });
    open.set([...open(), decision(5, '2026-12-07T10:07:00Z')]);
    TestBed.tick();
    expect(reported).toEqual([]);
    hasFocus = false;
    open.set([...open(), decision(6, '2026-12-07T10:08:00Z')]);
    TestBed.tick();
    expect(reported.map(report => report.notices.map(notice => notice.kind === 'decision' && notice.decisionId))).toEqual([[6]]);
  });

  it('does not suppress an ask because its lead is hidden behind Overview', () => {
    settle();
    viewing.set({ kind: 'lead', scopeId: 'scope', leadId: 3 });
    overviewOpen.set(true);
    open.set([decision(4, '2026-12-07T10:06:00Z')]);
    TestBed.tick();
    expect(reported).toHaveLength(1);
  });

  it('starts over for a new scope and routes clicks only for its own scope', () => {
    settle();
    activate?.({ scopeId: 'other', target: { kind: 'decision', decisionId: 9, leadId: 3 } });
    expect(leadsStore.openDecision).not.toHaveBeenCalled();
    activate?.({ scopeId: 'scope', target: { kind: 'decision', decisionId: 9, leadId: 3 } });
    expect(leadsStore.openDecision).toHaveBeenCalledWith(9);
    summaries.set([lead(5, 'ok')]);
    TestBed.tick();
    activate?.({ scopeId: 'scope', target: { kind: 'lead', leadId: 5 } });
    expect(leadsStore.openLead).toHaveBeenCalledWith(5, 2);

    decisionsLoading.set(true); scopeId.set('scope-2'); open.set([decision(7, '2026-12-07T11:00:00Z')]);
    TestBed.tick();
    decisionsLoading.set(false);
    TestBed.tick();
    expect(reported).toEqual([]);
  });
});
