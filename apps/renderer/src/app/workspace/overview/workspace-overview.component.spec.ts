import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { BackendResult, LeadDecision, LeadSummary, WorkOverviewPage, WorkOverviewQuery, WorkOverviewRow, WorkOverviewSection } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { DecisionsStore } from '../../leads/application/decisions.store';
import { LeadsStore } from '../../leads/application/leads.store';
import { WindowVisibilityService } from '../../shell/window-visibility.service';
import type { TaskOutline } from '../../tasks';
import { WorkspaceStore } from '../workspace.store';
import { WorkspaceOverviewComponent, type WorkspaceOverviewTarget } from './workspace-overview.component';
import { WorkspaceOverviewStore } from './workspace-overview.store';

type Result = BackendResult<WorkOverviewPage>;
const ask: WorkOverviewRow = {
  key: 'session:90', projectName: 'Dispatch', repoId: 6, repoName: 'shop', taskName: 'Guest checkout',
  title: 'Delivery promise', text: 'Where should guests see the date?', at: '2026-11-01T10:00:00Z',
  signal: 'question', working: true, blocking: false, unread: false,
  destination: { kind: 'task', projectId: 7, taskId: 4, sessionId: 90, actionable: true },
};
const decision: WorkOverviewRow = {
  ...ask, key: 'decision:2', signal: 'decision', decisionKind: 'approval', title: 'Checkout revamp',
  text: 'Merge the guest checkout change?', working: false,
  destination: { kind: 'decision', projectId: 7, leadId: 11, decisionId: 2, version: 3 },
};
const review: WorkOverviewRow = {
  ...ask, key: 'lead:11', title: 'Checkout revamp', signal: 'review', text: 'Keyboard checkout now works.',
  progress: { ready: 2, working: 1, total: 4, done: 0 },
  destination: { kind: 'lead', projectId: 7, leadId: 11, taskId: 4 },
};
function group(section: WorkOverviewSection['section'], ...items: WorkOverviewRow[]): WorkOverviewSection {
  return { section, items, count: items.length, countExact: true, nextCursor: null };
}
function page(...sections: WorkOverviewSection[]): Result {
  return { ok: true, value: { revision: 1, asOf: '2026-11-01T11:00:00Z', sections } };
}
function deferred() {
  let resolve!: (value: Result) => void;
  const promise = new Promise<Result>(done => { resolve = done; });
  return { promise, resolve };
}
async function settle() {
  TestBed.tick();
  await Promise.resolve();
  TestBed.tick();
}
function setup() {
  const hidden = signal(false), enabled = signal(true);
  const summaries = signal<readonly LeadSummary[]>([]), decisions = signal<readonly LeadDecision[]>([]);
  const workspace = {
    scopeId: signal('lease-a'), navigationEpoch: signal(1), workAvailable: signal(true), overviewOpen: signal(true),
    offline: signal(false), workspaceRevision: signal(1), leadsRevision: signal(0), taskReviewAvailable: signal(true),
    projects: signal([{ id: '1', name: 'Payments' }]), tasks: signal<readonly TaskOutline[]>([]), taskOwners: signal(new Map()),
    sessionFacts: signal(new Map()), taskRecord: vi.fn(),
  };
  const read = vi.fn<(scope: string, input: WorkOverviewQuery) => Promise<Result>>()
    .mockResolvedValue(page(group('attention', ask, decision), group('results', review)));
  TestBed.configureTestingModule({
    providers: [
      WorkspaceOverviewStore,
      { provide: WorkspaceStore, useValue: workspace },
      { provide: LeadsStore, useValue: { enabled, summaries } },
      { provide: DecisionsStore, useValue: { open: decisions } },
      { provide: WindowVisibilityService, useValue: { hidden } },
      { provide: ELEVENEX_BRIDGE, useValue: { workspaceWorkOverview: read } },
    ],
  });
  const store = TestBed.inject(WorkspaceOverviewStore);
  const mount = () => {
    const fixture = TestBed.createComponent(WorkspaceOverviewComponent);
    const root: HTMLElement = fixture.nativeElement;
    const search = () => root.querySelector<HTMLInputElement>('[data-overview-search]')!;
    const rows = () => Array.from(root.querySelectorAll<HTMLButtonElement>('[data-overview-key]'));
    fixture.detectChanges();
    return { fixture, root, search, rows };
  };
  return { store, workspace, hidden, enabled, read, mount, summaries, decisions };
}

describe('Overview reads', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

  it('only reads while open and visible, coalesces revisions and discards superseded leases and visibility lifetimes', async () => {
    const { workspace, read, hidden, store, enabled } = setup();
    workspace.overviewOpen.set(false);
    await settle();
    expect(read).not.toHaveBeenCalled();
    const first = deferred();
    read.mockReturnValueOnce(first.promise);
    workspace.overviewOpen.set(true);
    await settle();
    expect(read).toHaveBeenCalledWith('lease-a', { includeLeads: true, limit: 6 });
    workspace.workspaceRevision.set(2); await settle();
    workspace.leadsRevision.set(3); await settle();
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve(page()); await settle();
    expect(read).toHaveBeenCalledTimes(2);
    const delayed = deferred();
    read.mockReturnValueOnce(delayed.promise);
    workspace.workspaceRevision.set(4); await settle();
    hidden.set(true); await settle();
    workspace.workspaceRevision.set(5); await settle();
    expect(read).toHaveBeenCalledTimes(3);
    hidden.set(false); await settle();
    delayed.resolve(page()); await settle();
    expect(store.page()?.sections[0]?.items[0]).toEqual(ask);
    const old = deferred();
    read.mockReturnValueOnce(old.promise);
    workspace.workspaceRevision.set(6); await settle();
    workspace.scopeId.set('lease-b'); enabled.set(false);
    read.mockResolvedValueOnce(page(group('attention', ask))); await settle();
    expect(read).toHaveBeenLastCalledWith('lease-b', { includeLeads: false, limit: 6 });
    old.resolve(page(group('results', review))); await settle();
    expect(store.page()?.sections[0]?.items).toEqual([ask]);
    workspace.offline.set(true); workspace.workAvailable.set(false); await settle();
    expect(store.page()?.sections[0]?.items).toEqual([ask]);
    workspace.offline.set(false); workspace.workAvailable.set(true); await settle();
    expect(read).toHaveBeenCalledTimes(7);
  });

  it('debounces across-page name searches and resets cursors and stale data on changes', async () => {
    vi.useFakeTimers();
    const { workspace, read, store } = setup();
    const more = { ...group('recent', review), nextCursor: 'opaque', count: 25, countExact: false };
    read.mockResolvedValue(page(more));
    await settle();
    store.selectProject('7', 'Dispatch'); await settle();
    store.showSection('recent'); await settle();
    const old = deferred();
    read.mockReturnValueOnce(old.promise);
    store.pageBy(1); await settle();
    expect(read).toHaveBeenLastCalledWith('lease-a', expect.objectContaining({ projectId: 7, section: 'recent', cursor: 'opaque' }));
    store.filter('di'); await settle();
    store.filter(' Dispatch '); await settle();
    old.resolve(page(group('recent', ask))); await settle();
    expect(store.page()).toBeNull();
    expect(read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(200); await settle();
    expect(read).toHaveBeenCalledTimes(5);
    expect(read).toHaveBeenLastCalledWith('lease-a', {
      section: 'recent', limit: 24, includeLeads: true, projectId: 7, query: 'Dispatch',
    });
    workspace.navigationEpoch.set(2); workspace.scopeId.set('other'); await settle();
    expect(store.search()).toBe('');
    expect(read).toHaveBeenLastCalledWith('other', { includeLeads: true, limit: 6 });
  });

  it('keeps previous data through a refresh failure, then recovers without acknowledging a reply', async () => {
    const { mount, read, workspace } = setup();
    const { root, rows } = mount();
    await settle();
    read.mockRejectedValueOnce(new Error('private transport error'));
    workspace.workspaceRevision.set(2); await settle();
    expect(rows()).toHaveLength(3);
    expect(root.querySelector('[role=alert]')?.textContent).toContain('Showing earlier work');
    expect(root.textContent).not.toContain('private transport error');
    read.mockResolvedValueOnce(page());
    root.querySelector<HTMLButtonElement>('[role=alert] button')!.click(); await settle();
    expect(root.textContent).toContain('Nothing waiting on you');
    expect(root.querySelector('[role=alert]')).toBeNull();
  });

  it('discards cursors when Leads visibility or the lease changes while preserving same-machine filters', async () => {
    const { workspace, read, enabled, store } = setup();
    read.mockResolvedValue(page({ ...group('progress', ask), nextCursor: 'older' }));
    store.selectProject('7', 'Dispatch');
    store.showSection('progress'); await settle();
    store.pageBy(1); await settle();
    enabled.set(false); await settle();
    const input = { projectId: 7, section: 'progress', includeLeads: false, limit: 24 };
    expect(read).toHaveBeenLastCalledWith('lease-a', input);
    store.pageBy(1); await settle();
    expect(read).toHaveBeenLastCalledWith('lease-a', { ...input, cursor: 'older' });
    workspace.scopeId.set('lease-b'); await settle();
    expect(read).toHaveBeenLastCalledWith('lease-b', input);
  });
});

describe('Overview navigation', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('opens the exact answer or review, keeps the independent working signal, and restores keyboard focus on Back', async () => {
    const { mount, workspace } = setup();
    const { fixture, root, search, rows } = mount();
    const targets: WorkspaceOverviewTarget[] = [];
    fixture.componentInstance.openRequested.subscribe(target => targets.push(target));
    fixture.componentRef.setInput('resumeLabel', 'Checkout revamp');
    const resume = vi.fn();
    fixture.componentInstance.resumeRequested.subscribe(resume);
    await settle();
    expect(document.activeElement).toBe(search());
    expect(root.textContent).toContain('Question · Running');
    expect(root.textContent).toContain('2 ready for review');
    expect(root.textContent).not.toContain('0 of 4 done');
    const down = () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    down();
    expect(document.activeElement).toBe(rows()[0]);
    rows()[0]!.click(); down(); rows()[1]!.click(); down(); rows()[2]!.click();
    expect(targets).toEqual([ask, decision, review].map(row => ({ scopeId: 'lease-a', destination: row.destination })));
    root.querySelector<HTMLButtonElement>('[data-overview-resume]')!.click();
    expect(resume).toHaveBeenCalledOnce();
    workspace.overviewOpen.set(false); fixture.destroy(); await settle();
    workspace.overviewOpen.set(true);
    const returned = mount(); await settle();
    expect(document.activeElement).toBe(returned.rows()[2]);
  });

  it('defers reordering under the pointer and rejects a replaced decision instead of opening a new version', async () => {
    const { mount, read, workspace } = setup();
    const { fixture, rows, root } = mount();
    const open = vi.fn();
    fixture.componentInstance.openRequested.subscribe(open);
    await settle();
    const updated: WorkOverviewRow = { ...decision,
      destination: { kind: 'decision', projectId: 7, leadId: 11, decisionId: 2, version: 4 } };
    read.mockResolvedValueOnce(page(group('attention', updated)));
    const region = root.querySelector('[data-overview-section]')!.parentElement!;
    region.dispatchEvent(new Event('pointerenter'));
    workspace.workspaceRevision.set(3); await settle();
    expect(rows()).toHaveLength(3);
    rows()[1]!.click(); await settle();
    expect(open).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
    expect(root.textContent).toContain('This item changed');
    rows()[0]!.click();
    expect(open).toHaveBeenCalledWith({ scopeId: 'lease-a', destination: updated.destination });
  });

  it('shows only existing ordinary navigation rows on an older engine, without a network read', async () => {
    const { mount, workspace, read } = setup();
    workspace.workAvailable.set(false);
    workspace.tasks.set([{ id: '7', title: 'Checkout', sessions: [
      { id: '10', title: 'Export invoices', status: 'running' },
      { id: '11', title: 'Private thread', status: 'done', kind: 'side' },
      { id: '12', title: 'Draft', status: 'queued', local: true },
    ] }]);
    workspace.taskRecord.mockReturnValue({ id: 7, projectId: 1, name: 'Checkout', repoId: 8 });
    const { root, rows } = mount(); await settle();
    expect(root.textContent).toContain('Only loaded work');
    expect(root.textContent).toContain('Export invoices');
    expect(root.textContent).not.toContain('Private thread');
    expect(rows()).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps undated session requests ahead of failures and shows ongoing work beside loaded Lead decisions', async () => {
    const { workspace, summaries, decisions, mount, store, read } = setup();
    workspace.workAvailable.set(false);
    const lead: LeadSummary = {
      id: 1, projectId: 1, repoId: 2, title: 'Checkout', autonomy: 'auto', sessionId: 10, checkoutWorkspaceId: 20,
      state: 'active', health: 'ok', goalState: 'working', openDecisions: 1, working: 2, ready: 0, done: 0, total: 3,
      unread: false, caption: '', version: 1, createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-01T10:05:00Z',
    };
    summaries.set([lead, { ...lead, id: 2, working: 0, thinking: true }, { ...lead, id: 3, working: 0, health: 'failed' }]);
    const request: LeadDecision = {
      id: 10, leadId: 1, leadTitle: lead.title, projectId: 1, entryId: null, taskId: null, sourceSessionId: null,
      kind: 'question', question: 'Keep guest checkout?', options: [], state: 'open', briefId: null, version: 1,
      escalatedBy: 'lead', withdrawReason: null, answer: null, delivery: 'pending', createdAt: lead.updatedAt, answeredAt: null,
    };
    decisions.set([request, { ...request, id: 2, leadId: 2 }, { ...request, id: 12, leadId: 4, createdAt: lead.createdAt }]);
    workspace.tasks.set([{ id: '7', title: 'Receipts', sessions: [
      { id: '90', title: 'Generate invoice', status: 'failed' },
      { id: '91', title: 'Include tax?', status: 'attention' },
    ] }]);
    workspace.taskRecord.mockReturnValue({ id: 7, projectId: 1, name: 'Receipts', updatedAt: lead.updatedAt });
    const { rows } = mount(); await settle();
    const items = store.page()?.sections.find(group => group.section === 'attention')?.items;
    expect(items?.map(item => item.key)).toEqual([
      'decision:12', 'decision:2', 'decision:10', 'session:91', 'lead:3', 'session:90',
    ]);
    expect(items?.[3]?.at).toBeNull();
    expect(rows()[0]?.textContent).not.toContain('Running');
    expect(rows()[1]?.textContent).toContain('Question · Running');
    expect(rows()[2]?.textContent).toContain('Question · Running');
    expect(rows()[3]?.textContent).toContain('Include tax?');
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps focus with the list when a question goes away and leaves typing alone on the next refresh', async () => {
    const { mount, workspace, read } = setup();
    const { search, rows } = mount();
    await settle();
    rows()[0]!.focus();
    read.mockResolvedValueOnce(page(group('attention', decision)));
    workspace.workspaceRevision.set(2); await settle();
    expect(document.activeElement).toBe(rows()[0]);
    expect(rows()[0]!.textContent).toContain(decision.text);
    search().focus();
    read.mockResolvedValueOnce(page(group('results', review)));
    workspace.workspaceRevision.set(3); await settle();
    expect(document.activeElement).toBe(search());
  });

  it('keeps public thread and review destinations distinct and blocks double navigation or offline opens', async () => {
    const { mount, workspace, read } = setup();
    const thread: WorkOverviewRow = {
      ...review, key: 'lead:30', signal: 'unread', unread: true, text: '<img src=x> Improved keyboard focus',
      destination: { kind: 'lead', projectId: 7, leadId: 30, rootId: 19, messageId: 38 },
    };
    read.mockResolvedValue(page(group('results', thread, review)));
    const { fixture, rows, root } = mount();
    const open = vi.fn();
    fixture.componentInstance.openRequested.subscribe(open);
    await settle();
    expect(root.querySelector('img')).toBeNull();
    expect(rows()[0]?.textContent).toContain('Read thread');
    expect(rows()[1]?.textContent).toContain('Review changes');
    rows()[0]!.click();
    expect(open).toHaveBeenCalledWith({ scopeId: 'lease-a', destination: thread.destination });
    fixture.componentRef.setInput('busy', true); await settle();
    rows()[1]!.click();
    workspace.offline.set(true); fixture.componentRef.setInput('busy', false); await settle();
    rows()[0]!.click();
    expect(open).toHaveBeenCalledOnce();
  });

  it('retains the page and reading position on re-entry and never presents a lower bound as an exact count', async () => {
    const { mount, read, workspace, store } = setup();
    const section = { ...group('recent', review), nextCursor: 'later', count: 40, countExact: false };
    read.mockResolvedValue(page(section));
    const { fixture, root } = mount();
    await settle();
    expect(root.querySelector('h2')?.parentElement?.textContent).toContain('40+');
    root.querySelector<HTMLButtonElement>('[data-overview-more]')!.click(); await settle();
    root.querySelector<HTMLButtonElement>('[data-overview-next]')!.click(); await settle();
    const viewport = root.querySelector<HTMLElement>('[aria-busy]')!;
    viewport.scrollTop = 90;
    viewport.dispatchEvent(new Event('scroll')); await settle();
    expect(store.position().scrollTop).toBe(90);
    fixture.destroy(); workspace.overviewOpen.set(false); await settle();
    workspace.overviewOpen.set(true);
    const returned = mount(); await settle();
    expect(read).toHaveBeenLastCalledWith('lease-a', expect.objectContaining({ cursor: 'later', section: 'recent' }));
    expect(returned.root.querySelector<HTMLElement>('[aria-busy]')?.scrollTop).toBe(90);
    returned.root.querySelector<HTMLButtonElement>('[data-overview-previous]')!.click(); await settle();
    expect(read).toHaveBeenLastCalledWith('lease-a', { includeLeads: true, section: 'recent', limit: 24 });
  });
});
