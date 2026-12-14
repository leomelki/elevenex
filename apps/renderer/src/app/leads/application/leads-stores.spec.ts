import { TestBed } from '@angular/core/testing';
import { computed, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendClientState, BackendResult, ElevenexBridge, LeadDecision, LeadInput, LeadOperation, LeadResult, LeadSummary } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import type { TaskOutline } from '../../tasks';
import { WorkspaceStore, type TaskOwner } from '../../workspace/workspace.store';
import type { WorkspaceSelection } from '../../workspace/workspace.models';
import { DecisionsStore } from './decisions.store';
import { LeadsStore } from './leads.store';
import { answerChoice, decisionView } from './lead-views';

const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const fail = (code: 'http' | 'outcome-unknown', message = 'Nope'): BackendResult<never> => ({ ok: false, error: { code, message } });
async function settle(): Promise<void> {
  for (let pass = 0; pass < 3; pass++) { TestBed.tick(); for (let index = 0; index < 20; index++) await Promise.resolve(); }
}

const lead: LeadSummary = {
  id: 7, projectId: 1, repoId: 2, title: 'Checkout revamp', autonomy: 'auto', sessionId: 70, checkoutWorkspaceId: 71,
  state: 'active', health: 'ok', goalState: 'working', openDecisions: 1, working: 2, ready: 0, done: 0, total: 3,
  unread: false, caption: '', version: 4, createdAt: '2026-12-07T10:00:00Z', updatedAt: '2026-12-07T10:00:00Z',
};
const decision: LeadDecision = {
  id: 12, leadId: 7, leadTitle: 'Checkout revamp', projectId: 1, entryId: null, taskId: 3, sourceSessionId: 5,
  kind: 'question', question: 'Remove the legacy coupon flow now, or keep a shim?',
  options: [{ label: 'Keep it behind a shim', suggested: true }, { label: 'Remove it now' }],
  state: 'open', briefId: null, version: 2, escalatedBy: 'lead', withdrawReason: null, answer: null, delivery: 'pending',
  createdAt: '2026-12-07T10:05:00Z', answeredAt: null,
};

type Handler<K extends LeadOperation> = (input: LeadInput<K>) => Promise<BackendResult<LeadResult<K>>>;

function setup(options: { readonly enabled?: boolean; readonly capability?: boolean } = {}) {
  // The workspace scope becomes current only after the backend lease is known, as in the app.
  const scope = signal<string | null>(null);
  const offline = signal(false);
  const owners = signal<ReadonlyMap<string, TaskOwner>>(new Map([['3', { leadId: 7, version: 1 }]]));
  const workspace = {
    scopeId: scope, offline, activeProject: signal('all'), restoring: signal(false), navigationEpoch: signal(1), setOverview: vi.fn(),
    leadsScopeId: computed(() => offline() ? null : scope()),
    leadsAvailable: signal(options.capability ?? true), leadsRevision: signal<number | null>(1), closed: signal(false),
    taskOwners: owners, selected: signal<WorkspaceSelection | null>(null), taskSelection: signal<{ scopeId: string; taskId: number } | null>(null),
    taskOwnershipVersion: () => 0, taskRecord: () => null, refresh: vi.fn(async () => undefined),
    tasks: signal<readonly TaskOutline[]>([{ id: '3', title: 'Remove v1 coupons', sessions: [] }]), projects: signal([]),
  };
  let backendListener!: (state: BackendClientState) => void;
  const handlers: { [K in LeadOperation]?: Handler<K> } = {
    leadsList: async () => ok({ items: [lead], nextCursor: null }),
    leadsGet: async () => ok({ ...lead, goal: 'Make checkout retries safe', entries: [], taskLimit: 6, taskPreset: { provider: 'claude' }, leadAgent: { provider: 'codex' },
      checkoutRef: 'main', checkoutCommit: '3f2a1c9aa', checkoutRefreshedAt: null, budgetUsd: null, spendUsd: null, rulesCount: 0, error: null }),
    decisionsList: async () => ok({ items: [decision], nextCursor: null }),
  };
  const calls: { operation: LeadOperation; input: unknown }[] = [];
  const method = <K extends LeadOperation>(operation: K) => vi.fn(async (_scope: string, input: LeadInput<K>) => {
    calls.push({ operation, input });
    const handler = handlers[operation] as Handler<K> | undefined;
    return handler ? handler(input) : fail('http', 'unhandled');
  });
  const bridge: Partial<ElevenexBridge> = {
    backendClientState: vi.fn(async () => ({ revision: 1, scope: { id: 'scope', environment: { kind: 'local' as const } } })),
    onBackendClientChanged: vi.fn((listener: (state: BackendClientState) => void) => { backendListener = listener; return vi.fn(); }),
    leadsList: method('leadsList'), leadsGet: method('leadsGet'), leadsCreate: method('leadsCreate'),
    leadsReleaseTask: method('leadsReleaseTask'), leadsAdoptTask: method('leadsAdoptTask'), leadsMessageAgent: method('leadsMessageAgent'),
    leadsNewConversation: method('leadsNewConversation'),
    decisionsList: method('decisionsList'), decisionsGet: method('decisionsGet'), decisionsAnswer: method('decisionsAnswer'),
  };
  localStorage.setItem('elevenex.leads.enabled', options.enabled === false ? 'off' : 'on');
  TestBed.configureTestingModule({ providers: [LeadsStore, DecisionsStore, { provide: WorkspaceStore, useValue: workspace }, { provide: ELEVENEX_BRIDGE, useValue: bridge }] });
  const leads = TestBed.inject(LeadsStore), decisions = TestBed.inject(DecisionsStore);
  return { leads, decisions, workspace, handlers, calls, scope, owners, emitBackend: (state: BackendClientState) => backendListener(state),
    async start() { await settle(); scope.set('scope'); await settle(); } };
}

beforeEach(() => localStorage.clear());
afterEach(() => { TestBed.resetTestingModule(); localStorage.clear(); });

describe('LeadsStore', () => {
  it('addresses review feedback outside the task page at its plan ownership version and rejects a different owner', async () => {
    const test = setup(), original = test.handlers.leadsGet!;
    test.handlers.leadsGet = async id => {
      const read = await original(id);
      if (!read.ok) return read;
      return ok({ ...read.value, entries: [{ id: 8, entryKey: 'forms', position: 0, title: 'Forms', brief: '', doneWhen: '', reportSpec: '',
        scope: [], after: [], base: 'default', origin: 'planned', taskId: 88, agentSessionId: 89, ownershipVersion: 4, stage: 'ready',
        queueReason: null, lastReport: null, branch: null, baseCommit: null }] });
    };
    test.handlers.leadsMessageAgent = async () => ok({ accepted: true });
    await test.start(); test.leads.open('lead', { leadId: 7 }); await settle();
    expect(await test.leads.messageAgent(88, 'Add a regression test', 7)).toBe(true);
    expect(test.calls.at(-1)?.input).toMatchObject({ taskId: 88, expectedOwnershipVersion: 4, text: 'Add a regression test' });
    test.owners.set(new Map([['88', { leadId: 9, version: 5 }]]));
    const count = test.calls.length;
    expect(await test.leads.messageAgent(88, 'Old target', 7)).toBe(false); expect(test.calls).toHaveLength(count);
  });
  it('coalesces switcher reads without replacing the filtered lead list or applying an old project reply', async () => {
    const test = setup();
    test.workspace.activeProject.set('1');
    await test.start();
    const other = { ...lead, id: 8, projectId: 2, title: 'Docs' };
    test.handlers.leadsList = async input => ok({ items: input.projectId ? [lead] : [lead, other], nextCursor: null });
    const first = test.leads.switchTargets();
    expect(test.leads.switchTargets()).toBe(first);
    expect((await first).map(item => item.id)).toEqual([7, 8]);
    expect(test.leads.summaries().map(item => item.id)).toEqual([7]);
    const stale = test.leads.switchTargets();
    test.workspace.activeProject.set('2');
    TestBed.tick();
    expect(await stale).toEqual([]);
  });

  it('keeps an explicitly opened off-page lead visible without enlarging the page or changing its cursor', async () => {
    const { leads, handlers, start, calls } = setup();
    const first = Array.from({ length: 24 }, (_, i) => ({ ...lead, id: i + 10 }));
    handlers.leadsList = async () => ok({ items: first, nextCursor: '33' });
    await start();
    await leads.openLead(7);
    await settle();
    expect(leads.summaries().map(row => row.id)).toEqual([7, ...first.map(row => row.id)]);
    await leads.reloadList();
    await leads.loadMore();
    expect(calls.filter(call => call.operation === 'leadsList').map(call => call.input)).toEqual([
      { limit: 24 }, { limit: 24 }, { limit: 24, cursor: '33' },
    ]);
    leads.closeMain();
    expect(leads.summaries()).toEqual(first);
  });

  it('rejects a close preview for a different version', async () => {
    const test = setup();
    await test.start();
    expect(await test.leads.close(7, 'stop', lead.version - 1)).toBe(false);
    expect(test.calls.some(call => call.operation === 'leadsClose')).toBe(false);
  });

  it('moves a lead to a new conversation at its version and reconciles an unconfirmed move instead of repeating it', async () => {
    const test = setup();
    test.handlers.leadsNewConversation = async input => ok({ ...lead, sessionId: 72, version: input.expectedVersion + 1, startupPending: true });
    await test.start(); test.leads.open('lead', { leadId: 7 }); await settle();
    expect(test.leads.newConversationSupported).toBe(true);
    expect(await test.leads.newConversation(7, { provider: 'claude', model: 'opus' }, '  Focus on the API.  ')).toBe(true);
    expect(test.calls.find(call => call.operation === 'leadsNewConversation')?.input).toMatchObject({
      leadId: 7, expectedVersion: 4, leadAgent: { provider: 'claude', model: 'opus' }, note: 'Focus on the API.' });
    expect(test.leads.selectedLead()).toMatchObject({ sessionId: 72, startupPending: true });

    test.handlers.leadsNewConversation = async () => fail('outcome-unknown', 'No reply');
    expect(await test.leads.newConversation(7, { provider: 'codex' }, '')).toBe(false);
    expect(test.calls.filter(call => call.operation === 'leadsNewConversation').at(-1)?.input).not.toHaveProperty('note');
    expect(test.leads.uncertain()).toContain('could not be confirmed');
    const count = test.calls.length;
    expect(await test.leads.newConversation(7, { provider: 'codex' }, '')).toBe(false);
    expect(test.calls).toHaveLength(count);
  });
  it('stays hidden and reads nothing until the device opt-in and engine capability agree', async () => {
    const off = setup({ enabled: false });
    await off.start();
    expect(off.leads.enabled()).toBe(false);
    expect(off.calls).toEqual([]);
    TestBed.resetTestingModule();
    const old = setup({ capability: false });
    await old.start();
    expect(old.leads.enabled()).toBe(false);
    expect(old.calls).toEqual([]);
  });

  it('excludes an older engine’s health card from both the decision list and the lead count', async () => {
    const test = setup();
    const legacy: LeadDecision = { ...decision, id: 33, kind: 'stuck', escalatedBy: 'elevenex', taskId: null, sourceSessionId: null };
    test.handlers.decisionsList = async () => ok({ items: [legacy, decision], nextCursor: null });
    await test.start();
    expect(test.decisions.open()).toEqual([decision]);
    expect(test.decisions.view(legacy.id)).toBeNull();
    expect(test.decisions.visibleCount(lead.id, 2)).toBe(1);
    expect(test.decisions.visibleCount(8, 2)).toBe(2);
  });

  it('loads a bounded page for the scope and drops a reply that arrives after the scope changed', async () => {
    const test = setup();
    let release!: (value: BackendResult<LeadResult<'leadsList'>>) => void;
    test.handlers.leadsList = () => new Promise(resolve => { release = resolve; });
    await test.start();
    expect(test.calls[0]).toEqual({ operation: 'leadsList', input: { limit: 24 } });
    test.scope.set('other');
    await settle();
    release(ok({ items: [lead], nextCursor: null }));
    await settle();
    expect(test.leads.summaries()).toEqual([]);
  });

  it('refetches only when the engine reports a new leads revision', async () => {
    const test = setup();
    await test.start();
    const reads = () => test.calls.filter(call => call.operation === 'leadsList').length;
    const before = reads();
    test.workspace.leadsRevision.set(1);
    await settle();
    expect(reads()).toBe(before);
    test.workspace.leadsRevision.set(2);
    await settle();
    expect(reads()).toBe(before + 1);
  });

  it('keeps the active lead and plan through an outage and revalidates on a new lease at the same revision', async () => {
    const test = setup();
    await test.start();
    test.leads.open('lead', { leadId: 7 });
    await settle();
    const detail = test.leads.selectedDetail();
    expect(detail?.id).toBe(7);
    let finishOldRead!: (value: BackendResult<LeadResult<'leadsList'>>) => void;
    test.handlers.leadsList = () => new Promise(resolve => { finishOldRead = resolve; });
    const stale = test.leads.reloadList();

    test.emitBackend({ revision: 2, scope: null });
    test.workspace.offline.set(true);
    await settle();
    const calls = test.calls.length;
    expect(test.leads.summaries()).toEqual([lead]);
    expect(test.leads.selectedDetail()).toBe(detail);
    expect(test.leads.selectedLeadId()).toBe(7);
    expect(await test.leads.releaseTask(3, { task: 'Task', lead: 'Lead' })).toBe(false);
    expect(test.calls).toHaveLength(calls);

    test.handlers.leadsList = async () => fail('http', 'Try again later');
    test.emitBackend({ revision: 3, scope: { id: 'recovered', environment: { kind: 'local' } } });
    test.scope.set('recovered');
    test.workspace.offline.set(false);
    await settle();
    expect(test.leads.viewing()).toMatchObject({ scopeId: 'recovered', leadId: 7 });
    expect(test.leads.error()).toBe('Try again later');
    expect(test.leads.summaries().map(item => item.id)).toEqual([7]);
    finishOldRead(ok({ items: [], nextCursor: null }));
    await stale;
    expect(test.leads.summaries().map(item => item.id)).toEqual([7]);

    test.handlers.leadsList = async () => ok({ items: [{ ...lead, title: 'Updated lead', version: 5 }], nextCursor: null });
    await test.leads.reloadList();
    expect(test.leads.selectedLead()?.title).toBe('Updated lead');
    expect(test.leads.error()).toBeNull();
  });

  it('clears cached leads and their selection when the workspace changes', async () => {
    const test = setup();
    await test.start();
    test.leads.open('lead', { leadId: 7 });
    await settle();
    test.workspace.navigationEpoch.update(epoch => epoch + 1);
    test.scope.set('other-machine');
    test.handlers.leadsList = () => new Promise(() => {});
    await settle();
    expect(test.leads.summaries()).toEqual([]);
    expect(test.leads.details().size).toBe(0);
    expect(test.leads.viewing()).toBeNull();
  });

  it('keeps the owner until takeover is confirmed and keeps an exact Undo receipt', async () => {
    const test = setup();
    await test.start();
    test.handlers.leadsReleaseTask = async () => fail('http', 'ownership_changed');
    const failed = test.leads.releaseTask(3, { task: 'Remove v1 coupons', lead: 'Checkout revamp' });
    expect(test.leads.owners().get('3')).toEqual({ leadId: 7, version: 1 });
    expect(await failed).toBe(false);
    expect(test.leads.owners().get('3')).toEqual({ leadId: 7, version: 1 });
    expect(test.leads.moveError()).toBe('ownership_changed');

    test.handlers.leadsReleaseTask = async input => ok({ taskId: input.taskId, ownerOrchestratorId: null, ownershipVersion: 2, withdrawnDecisions: 1, droppedQueuedMessages: 1 });
    expect(await test.leads.releaseTask(3, { task: 'Remove v1 coupons', lead: 'Checkout revamp' })).toBe(true);
    expect(test.leads.owners().has('3')).toBe(false);
    expect(test.calls.at(-1)?.input).toMatchObject({ taskId: 3, expectedOwnershipVersion: 1 });
    const move = test.leads.lastMove()!;
    expect(move.previous).toEqual({ leadId: 7, version: 1 });
    expect(test.leads.canUndo(move)).toBe(true);
    // Another change to ownership makes Undo inexact; the receipt offers Give back instead.
    test.owners.set(new Map([['3', { leadId: 9, version: 3 }]]));
    expect(test.leads.canUndo(move)).toBe(false);
    expect(test.leads.owners().get('3')).toEqual({ leadId: 9, version: 3 });
  });

  it('keeps an interrupted takeover under its last confirmed owner until task records catch up', async () => {
    const test = setup();
    await test.start();
    let finish!: (value: BackendResult<LeadResult<'leadsReleaseTask'>>) => void;
    test.handlers.leadsReleaseTask = () => new Promise(resolve => { finish = resolve; });
    const move = test.leads.releaseTask(3, { task: 'Task', lead: 'Lead' });
    test.emitBackend({ revision: 2, scope: null });
    test.workspace.offline.set(true);
    await settle();
    finish(ok({ taskId: 3, ownerOrchestratorId: null, ownershipVersion: 2, withdrawnDecisions: 0, droppedQueuedMessages: 0 }));
    expect(await move).toBe(false);
    expect(test.leads.owners().get('3')).toEqual({ leadId: 7, version: 1 });
    expect(test.leads.moving().size).toBe(0);
  });

  it('reuses the request ID when an unconfirmed lead creation is retried', async () => {
    const test = setup();
    await test.start();
    test.handlers.leadsCreate = async () => fail('outcome-unknown');
    const input = { projectId: 1, repoId: 2, goal: 'Make retries safe', autonomy: 'ask' as const, taskPreset: { provider: 'claude' as const }, leadAgent: { provider: 'codex' as const } };
    expect(await test.leads.create(input)).toBeNull();
    expect(test.leads.creating()?.uncertain).toBe(true);
    test.handlers.leadsCreate = async () => ok({ ...lead, id: 8, autonomy: 'ask' });
    expect((await test.leads.create(input))?.id).toBe(8);
    const ids = test.calls.filter(call => call.operation === 'leadsCreate').map(call => (call.input as { requestId: string }).requestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(test.leads.selectedLeadId()).toBe(8);
  });

  it('uses a fresh request ID when the lead draft changes after a failed start', async () => {
    const test = setup();
    await test.start();
    test.handlers.leadsCreate = async () => fail('outcome-unknown');
    const input = { projectId: 1, repoId: 2, goal: 'Draft goal', autonomy: 'ask' as const, taskPreset: { provider: 'claude' as const }, leadAgent: { provider: 'codex' as const } };
    expect(await test.leads.create(input)).toBeNull();
    const requestId = test.leads.creating()?.requestId;
    await test.leads.create({ ...input, goal: 'Revised goal' });
    expect(test.leads.creating()?.requestId).not.toBe(requestId);
  });
});

describe('LeadsStore closed history', () => {
  const closedLead: LeadSummary = { ...lead, id: 9, title: 'Old goal', state: 'closed', health: 'ok', goalState: 'closed', updatedAt: '2020-01-02T00:00:00Z' };

  it('reads closed leads only in the Closed view, apart from the open list, and rereads on reopening', async () => {
    const test = setup();
    test.handlers.leadsList = async input => ok({ items: input.state === 'closed' ? [closedLead, lead] : [lead], nextCursor: input.state === 'closed' && !input.cursor ? 'c2' : null });
    await test.start();
    const closedReads = () => test.calls.filter(call => call.operation === 'leadsList' && (call.input as { state?: string }).state === 'closed');
    expect(closedReads()).toHaveLength(0);
    expect(test.leads.summaries().map(item => item.id)).toEqual([7]);

    test.workspace.closed.set(true);
    await settle();
    expect(closedReads()[0]?.input).toEqual({ state: 'closed', limit: 24 });
    // An engine that ignored the filter can't leak open leads into history.
    expect(test.leads.closedLeads().map(item => item.id)).toEqual([9]);
    expect(test.leads.summaries().map(item => item.id)).toEqual([7]);
    expect(test.leads.closedHasMore()).toBe(true);
    await test.leads.loadMoreClosed();
    expect(closedReads()[1]?.input).toEqual({ state: 'closed', limit: 24, cursor: 'c2' });

    // Opening a closed lead resolves it from history; its detail is read by ID as usual.
    test.leads.open('lead', { leadId: 9 });
    await settle();
    expect(test.leads.selectedLead()?.state).toBe('closed');
    expect(test.calls.some(call => call.operation === 'leadsGet' && call.input === 9)).toBe(true);

    test.workspace.closed.set(false);
    await settle();
    expect(test.leads.closedLeads()).toEqual([]);
    test.workspace.closed.set(true);
    await settle();
    expect(closedReads()).toHaveLength(3);
    expect(closedReads()[2]?.input).toEqual({ state: 'closed', limit: 24 });
    expect(test.leads.closedLeads().map(item => item.id)).toEqual([9]);
  });

  it('keeps a failed closed read retryable without touching the open list', async () => {
    const test = setup();
    await test.start();
    test.handlers.leadsList = async input => input.state === 'closed' ? fail('http', 'History unavailable') : ok({ items: [lead], nextCursor: null });
    test.workspace.closed.set(true);
    await settle();
    expect(test.leads.closedError()).toBe('History unavailable');
    expect(test.leads.summaries().map(item => item.id)).toEqual([7]);
    test.handlers.leadsList = async () => ok({ items: [closedLead], nextCursor: null });
    await test.leads.loadMoreClosed();
    expect(test.leads.closedLeads()).toEqual([closedLead]);
    expect(test.leads.closedError()).toBeNull();
    test.workspace.offline.set(true);
    await settle();
    expect(test.leads.closedLeads()).toEqual([closedLead]);
  });
});

describe('DecisionsStore', () => {
  const draft = (label: string, optionId: string) => ({ choice: { kind: 'option' as const, optionId, label }, note: '', delegated: false, remember: false });

  it('rejects stale decision intents and coalesces rapid dispatches', async () => {
    const test = setup();
    await test.start();
    const input = draft('Remove it now', '1');
    await test.decisions.answer(12, input, 1);
    expect(test.calls.filter(call => call.operation === 'decisionsAnswer')).toHaveLength(0);
    await Promise.all([test.decisions.answer(12, input, 2), test.decisions.answer(12, input, 2)]);
    expect(test.calls.filter(call => call.operation === 'decisionsAnswer')).toHaveLength(1);
  });

  it('never restores an answered decision from a late detail read or stale list', async () => {
    const test = setup();
    await test.start();
    let finish!: (value: BackendResult<LeadDecision>) => void;
    test.handlers.decisionsGet = () => new Promise(resolve => { finish = resolve; });
    const slow = test.decisions.load(12);
    test.handlers.decisionsAnswer = async input => ok({ status: 'answered', decision: {
      ...decision, state: 'answered', version: 3, delivery: 'sent',
      answer: { choice: input.choice, note: input.note, delegated: false, remember: false },
    } });
    const answer = draft('Remove it now', '1');
    await test.decisions.answer(12, answer, 2);
    finish(ok(decision));
    await slow;
    test.handlers.decisionsGet = async () => ok(decision);
    test.workspace.leadsRevision.set(2);
    await settle();
    expect(test.decisions.record(12)).toMatchObject({ state: 'answered', version: 3 });
    expect(test.decisions.open()).toEqual([]);
    await test.decisions.answer(12, answer, 2);
    expect(test.calls.filter(call => call.operation === 'decisionsAnswer')).toHaveLength(1);
  });

  it('records exactly the non-suggested choice at the current version', async () => {
    const test = setup();
    await test.start();
    test.handlers.decisionsAnswer = async input => ok({ status: 'answered', decision: { ...decision, state: 'answered', version: 3, delivery: 'sent',
      answer: { choice: input.choice, note: input.note, delegated: input.delegated, remember: input.remember } } });
    await test.decisions.answer(12, draft('Remove it now', '1'), decision.version);
    expect(test.calls.at(-1)?.input).toMatchObject({ decisionId: 12, expectedVersion: 2, choice: 'Remove it now', delegated: false });
    expect(test.decisions.lifecycles().get(12)).toMatchObject({ phase: 'sent', answer: { label: 'Remove it now' } });
    expect(test.decisions.open()).toEqual([]);
  });

  it('shows a conflict with the other answer instead of recording a second one', async () => {
    const test = setup();
    await test.start();
    test.handlers.decisionsAnswer = async () => ok({ status: 'conflict', decision: { ...decision, state: 'answered', version: 3, delivery: 'sent',
      answer: { choice: 'Keep it behind a shim', note: '', delegated: false, remember: false } } });
    await test.decisions.answer(12, draft('Remove it now', '1'), decision.version);
    expect(test.decisions.lifecycles().get(12)).toEqual({ phase: 'conflict', conflict: { label: 'Keep it behind a shim', delegated: false, remember: false } });
  });

  it('keeps the draft on failure and retries the same draft with the same request ID', async () => {
    const test = setup();
    await test.start();
    test.handlers.decisionsAnswer = async () => fail('http', 'Server busy');
    await test.decisions.answer(12, draft('Remove it now', '1'), decision.version);
    expect(test.decisions.lifecycles().get(12)).toMatchObject({ phase: 'error', error: 'Server busy' });
    test.handlers.decisionsAnswer = async () => ok({ status: 'answered', decision: { ...decision, state: 'answered', version: 3, delivery: 'acted',
      answer: { choice: 'Remove it now', note: '', delegated: false, remember: false } } });
    await test.decisions.answer(12, draft('Remove it now', '1'), decision.version);
    const ids = test.calls.filter(call => call.operation === 'decisionsAnswer').map(call => (call.input as { requestId: string }).requestId);
    expect(ids[0]).toBe(ids[1]);
    expect(test.decisions.lifecycles().get(12)?.phase).toBe('acted');
  });

  it('reconciles an unconfirmed answer from durable state before offering Retry', async () => {
    const test = setup();
    await test.start();
    test.handlers.decisionsAnswer = async () => fail('outcome-unknown');
    test.handlers.decisionsGet = async () => ok({ ...decision, state: 'answered', version: 3, delivery: 'sent', answer: { choice: 'Remove it now', note: '', delegated: false, remember: false } });
    await test.decisions.answer(12, draft('Remove it now', '1'), decision.version);
    expect(test.decisions.lifecycles().get(12)).toMatchObject({ phase: 'sent', answer: { label: 'Remove it now' } });
  });
});

describe('lead view mappings', () => {
  it('marks default-branch merges as deliberate approvals and records options by exact label', () => {
    const approval = decisionView({ ...decision, kind: 'approval', question: 'Merge #1931 into main', options: [{ label: 'Merge #1931', detail: '3 files · checks passed' }] }, null, [], []);
    expect(approval.approval).toEqual({ action: 'Merge #1931 into main', primaryLabel: 'Merge #1931', deliberate: true, summary: '3 files · checks passed' });
    const question = decisionView(decision, null, [{ id: '3', title: 'Remove v1 coupons', sessions: [] }], []);
    expect(question.source).toEqual({ taskId: '3', sessionId: '5', title: 'Remove v1 coupons' });
    expect(question.options.map(option => [option.id, option.suggested === true])).toEqual([['0', true], ['1', false]]);
    expect(answerChoice(question, { choice: { kind: 'option', optionId: '1', label: 'stale label' }, note: '', delegated: false, remember: false })).toBe('Remove it now');
    expect(answerChoice(question, { choice: null, note: '', delegated: true, remember: false })).toBe('');
  });
});
