import { SessionChatDrafts } from '../../session-chat/session-chat-drafts';
import { taskArtefactLink } from '@elevenex/shared';
import type { BackendResult, ElevenexBridge, SessionChatItem, TaskAppRun } from '@elevenex/shared';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { InteractivityChecker } from '@angular/cdk/a11y';
import { ConnectedWorkspaceFixture } from '../../../../preview/connected-workspace-fixture';
import { previewChatState } from '../../../../preview/session-chat-fixture';
import { LeadsWorkspaceFixture } from '../../../../preview/leads-workspace-fixture';
import { ProjectJourneyFixture } from '../../../../preview/project-journey-fixture';
import { BackendClientService, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { LeadsPreferenceService } from '../../leads/application/leads-preference.service';
import { LeadsStore } from '../../leads/application/leads.store';
import { DecisionsStore } from '../../leads/application/decisions.store';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { WorkspacePanelNavigation } from '../../workspace/workspace-panel-navigation';
import { WorkspacePanelHistory } from '../../workspace/workspace-panel-history';
import { WorkspaceOverviewNavigation } from '../../workspace/workspace-overview-navigation';
import { SessionChatComponent } from '../../session-chat/session-chat.component';
import { MachineWorkspaceComponent } from './machine-workspace.component';

async function settle(fixture: ComponentFixture<MachineWorkspaceComponent>): Promise<void> {
  for (let pass = 0; pass < 40; pass++) { await Promise.resolve(); fixture.detectChanges(); }
  await fixture.whenStable();
}
function setup(terminalOpen?: ElevenexBridge['taskTerminalOpenPort'], terminalCopy?: ElevenexBridge['taskTerminalCopyPort'], openReview?: ElevenexBridge['taskReviewOpenWindow']) {
  TestBed.configureTestingModule({ providers: [ConnectedWorkspaceFixture, BackendClientService, {
    provide: ELEVENEX_BRIDGE, useFactory: (platform: ConnectedWorkspaceFixture) => Object.assign(platform,
      terminalOpen ? { taskTerminalOpenPort: terminalOpen } : {}, terminalCopy ? { taskTerminalCopyPort: terminalCopy } : {}, openReview ? { taskReviewOpenWindow: openReview } : {}),
    deps: [ConnectedWorkspaceFixture],
  }] });
  return { ...mountWorkspace(), platform: TestBed.inject(ConnectedWorkspaceFixture) };
}
function mountWorkspace() {
  const fixture = TestBed.createComponent(MachineWorkspaceComponent);
  fixture.componentRef.setInput('machine', { id: 'local', name: 'This Mac', kind: 'local', conn: 'live' });
  fixture.componentRef.setInput('active', true);
  fixture.detectChanges();
  return { fixture, component: fixture.componentInstance, root: fixture.nativeElement as HTMLElement };
}
function mountLeadWorkspace() {
  TestBed.configureTestingModule({ providers: [LeadsWorkspaceFixture, BackendClientService,
    { provide: ELEVENEX_BRIDGE, useExisting: LeadsWorkspaceFixture }] });
  TestBed.inject(LeadsPreferenceService).set('on');
  const platform = TestBed.inject(LeadsWorkspaceFixture);
  platform.seedPanelTools();
  const mounted = mountWorkspace();
  const services = mounted.fixture.debugElement.injector;
  return { ...mounted, platform, leads: services.get(LeadsStore), nav: services.get(WorkspacePanelNavigation),
    intents: services.get(PanelToolIntents), decisions: services.get(DecisionsStore), history: services.get(WorkspacePanelHistory) };
}
function mountOverview(scene = 'ready') {
  TestBed.configureTestingModule({ providers: [BackendClientService,
    { provide: ProjectJourneyFixture, useFactory: () => new ProjectJourneyFixture(scene) },
    { provide: ELEVENEX_BRIDGE, useExisting: ProjectJourneyFixture },
  ] });
  TestBed.inject(LeadsPreferenceService).set('on');
  const platform = TestBed.inject(ProjectJourneyFixture);
  const { fixture, root, component } = mountWorkspace();
  const services = fixture.debugElement.injector;
  const click = async (selector: string) => {
    const button = root.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).not.toBeNull();
    button!.click();
    await settle(fixture);
  };
  return { fixture, root, component, platform, click, store: component.store, history: services.get(WorkspacePanelHistory),
    nav: services.get(WorkspacePanelNavigation), work: services.get(WorkspaceOverviewNavigation), leads: services.get(LeadsStore) };
}

// Each test mounts the full connected workspace (the first also pays its one-time
// setup), which takes 1–2 s locally and several times longer on a busy CI runner.
describe('Connected workspace composition', { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: !query.includes('max-width'), addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('keeps hidden writing and pinned tools intact, and returns across projects to the focused Overview row', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, root, component, platform, click, store, nav, history } = mountOverview();
    await settle(fixture);
    await store.selectProject('1');
    store.selectSession({ taskId: '11', sessionId: '101' });
    store.filter.set('running');
    nav.visit({ taskId: 11, tool: 'code' });
    nav.pin(true);
    await settle(fixture);
    expect(platform.overviewQueries).toHaveLength(0);
    const draft = root.querySelector<HTMLTextAreaElement>('ex-session-chat ex-composer textarea')!;
    draft.value = 'Keep this unfinished thought';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    draft.focus();
    component.shortcut(new KeyboardEvent('keydown', { key: 'O', ctrlKey: true, shiftKey: true }));
    await settle(fixture);
    expect(root.querySelector('[aria-label="Overview"]')?.getAttribute('aria-current')).toBe('page');
    expect(draft.closest('[inert]')).not.toBeNull();
    expect(platform.overviewQueries).toHaveLength(1);
    expect(platform.sentChatActions).toEqual([]);
    expect(platform.feed.reads).toEqual([]);
    expect(nav.open()).toBe(false);
    await click('[data-overview-key="session:4102"]');
    expect(store.activeProject()).toBe('2');
    expect(root.querySelector('ex-leads-sidebar ex-needs-you-list')?.textContent ?? '').not.toContain('Keep /v1/coupons');
    expect(store.selected()).toMatchObject({ taskId: 41, sessionId: 4102 });
    expect(document.activeElement).toBe(root.querySelector('ex-session-chat .question'));
    expect(platform.sentChatActions).toEqual([]);
    await history.go(-1);
    await settle(fixture);
    expect(store.activeProject()).toBe('1');
    expect(store.filter()).toBe('running');
    expect(store.overviewOpen()).toBe(true);
    expect(document.activeElement).toBe(root.querySelector('[data-overview-key="session:4102"]'));
    await click('[data-overview-resume]');
    expect(store.selected()?.sessionId).toBe(101);
    expect(root.querySelector<HTMLTextAreaElement>('ex-session-chat ex-composer textarea')?.value).toBe('Keep this unfinished thought');
    expect([nav.pinned(), nav.open(), nav.tool(), nav.taskId()]).toEqual([true, true, 'code', 11]);
    expect(platform.sentAnswers).toEqual([]);
  });

  it('focuses an actual permission without granting it, rejects a stale scope and preserves Back and Forward', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, platform, root, click, store, work, history } = mountOverview();
    platform.chat.scenario('permission', 4102);
    await settle(fixture);
    await click('[aria-label="Overview"]');
    const destination = { kind: 'task', projectId: 2, taskId: 41, sessionId: 4102, actionable: true } as const;
    await work.open({ scopeId: 'another-machine', destination });
    expect(store.selected()).toBeNull();
    expect(store.overviewOpen()).toBe(true);
    await click('[data-overview-key="session:4102"]');
    expect(document.activeElement).toBe(root.querySelector('ex-session-chat ex-approval-card'));
    expect(platform.sentChatActions).toEqual([]);
    await history.go(-1);
    await settle(fixture);
    expect(store.overviewOpen()).toBe(true);
    await history.go(1);
    await settle(fixture);
    expect(store.selected()).toMatchObject({ taskId: 41, sessionId: 4102 });
    expect(store.overviewOpen()).toBe(false);
    expect(platform.sentChatActions).toEqual([]);
  });

  it('opens the exact off-page decision and its lead without answering another item', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, platform, root, click, store, leads, nav } = mountOverview('decisions');
    await settle(fixture);
    await store.selectProject('3');
    await click('[aria-label="Overview"]');
    await click('[data-overview-key="decision:31"]');
    expect(store.activeProject()).toBe('1');
    expect(leads.viewing()).toMatchObject({ kind: 'queue', key: 'decision:31' });
    expect(nav.mainLead()).toBe(7);
    expect(root.querySelector('ex-decision-queue ex-decision-card')?.textContent).toContain('Keep /v1/coupons');
    expect(root.querySelector('ex-decision-queue')?.contains(document.activeElement)).toBe(true);
    expect(platform.sentAnswers).toEqual([]);
    expect(platform.sentSessionCreates).toEqual([]);
  });

  it('opens a checked branch review from the same lead that has a pending question', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, click, nav, leads, platform } = mountOverview();
    await settle(fixture);
    await click('[aria-label="Overview"]');
    await click('[data-overview-key="lead:7"]');
    expect(leads.selectedLeadId()).toBe(7);
    expect([nav.open(), nav.taskId(), nav.tool()]).toEqual([true, 21, 'changes']);
    expect(platform.sentAnswers).toEqual([]);
    expect(platform.sentGitActions).toEqual([]);
  });

  it('opens Overview from the command palette with focus in search after the modal closes', async () => {
    vi.spyOn(InteractivityChecker.prototype, 'isVisible').mockReturnValue(true);
    const { fixture, component, root } = setup();
    await settle(fixture);
    const opener = root.querySelector<HTMLButtonElement>('button[aria-label="Search tasks and tools"]')!;
    opener.focus();
    component.shortcut(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    await settle(fixture);
    const field = document.querySelector<HTMLInputElement>('[role="dialog"] input[role="combobox"]')!;
    field.value = 'Overview';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(fixture);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle(fixture);
    expect(component.store.overviewOpen()).toBe(true);
    expect(document.activeElement).toBe(root.querySelector('[data-overview-search]'));
    expect(root.querySelector('ex-workspace-overview')?.textContent).toContain('loaded work');
  });

  it('resumes each project’s previous lead from the keyboard, and lets an explicit newer session win', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, component, leads, store, click } = mountOverview();
    const switchProject = async (id: string) => {
      component.shortcut(new KeyboardEvent('keydown', { key: id, ctrlKey: true }));
      await settle(fixture);
    };
    await settle(fixture);
    await switchProject('1');
    await click('[data-focus-key="lead:7"]');
    await switchProject('2');
    expect(leads.selectedLeadId()).toBeNull();
    await click('[data-focus-key="lead:87"]');
    await switchProject('1');
    expect([store.activeProject(), leads.selectedLeadId()]).toEqual(['1', 7]);
    await click('ex-task-list [data-session-id="101"] .select');
    await switchProject('2');
    expect(leads.selectedLeadId()).toBe(87);
    await switchProject('1');
    expect([leads.viewing(), store.selected()?.sessionId]).toEqual([null, 101]);
  });

  it('ignores a pending lead read when another project opens and rejects an obsolete decision version', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, platform, work, store, history, click, leads } = mountOverview();
    await settle(fixture);
    await click('[aria-label="Overview"]');
    const scopeId = store.scopeId()!;
    const detail = await platform.leadsGet(scopeId, 87);
    let finish!: () => void;
    vi.spyOn(platform, 'leadsGet').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(detail); }));
    const loading = work.open({ scopeId, destination: { kind: 'lead', leadId: 87, projectId: 2 } });
    history.selectProject('3');
    await settle(fixture);
    await click('[aria-label="Overview"]');
    finish();
    await loading;
    expect([store.overviewOpen(), store.activeProject(), leads.viewing()]).toEqual([true, '3', null]);
    await work.open({ scopeId, destination: { kind: 'decision', projectId: 1, leadId: 7, decisionId: 31, version: 999 } });
    expect(work.error()).toContain('changed');
    expect(store.overviewOpen()).toBe(true);
    expect(platform.sentAnswers).toEqual([]);
  });

  it('selects either the lead or the current session in the sidebar', async ({ onTestFinished }) => {
    TestBed.configureTestingModule({ providers: [
      LeadsWorkspaceFixture, BackendClientService,
      { provide: ELEVENEX_BRIDGE, useExisting: LeadsWorkspaceFixture },
    ] });
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    TestBed.inject(LeadsPreferenceService).set('on');
    const { fixture, root } = mountWorkspace();
    await settle(fixture);
    const lead = root.querySelector<HTMLButtonElement>('[data-focus-key="lead:7"]')!;
    const ownSession = 'ex-task-list [data-session-id="101"] .select';
    const ledSession = 'ex-lead-outline [data-session-id="231"] .select';
    const currentRows = () => [...root.querySelectorAll('ex-workspace-navigation [aria-current="true"]')];

    root.querySelector<HTMLButtonElement>(ownSession)!.click();
    await settle(fixture);
    expect(currentRows()).toEqual([root.querySelector(ownSession)]);

    lead.click();
    await settle(fixture);
    expect(currentRows()).toEqual([lead]);
    expect(root.querySelector('ex-lead-view')).not.toBeNull();

    root.querySelector<HTMLButtonElement>('ex-lead-outline [data-task-id="23"] header .toggle')!.click();
    await settle(fixture);
    root.querySelector<HTMLButtonElement>(ledSession)!.click();
    await settle(fixture);
    expect(currentRows()).toEqual([root.querySelector(ledSession)]);
    expect(root.querySelector('ex-lead-view')).toBeNull();

    lead.click();
    await settle(fixture);
    expect(currentRows()).toEqual([lead]);
  });

  it('keeps decisions unique and writing separate across the Lead feed, a reply, side questions and agent history', async () => {
    const { fixture, platform, root } = mountLeadWorkspace();
    platform.seedThreads();
    await settle(fixture);
    const click = async (selector: string) => {
      root.querySelector<HTMLButtonElement>(selector)!.click();
      await settle(fixture);
    };
    const editor = (name: string) => root.querySelector<HTMLTextAreaElement>('ex-lead-feed textarea[aria-label="' + name + '"]')!;
    const type = (input: HTMLTextAreaElement, value: string) => {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      fixture.detectChanges();
    };
    await click('[data-focus-key="lead:7"]');
    expect(root.querySelector('ex-lead-view ex-session-chat')).toBeNull();
    expect(root.querySelectorAll('[data-lead-decision="31"]')).toHaveLength(1);
    expect(root.querySelector('ex-lead-tool-handoff')).not.toBeNull();
    type(editor('Message the lead'), 'Main draft');
    await click('[data-reply="5"]');
    type(editor('Reply in thread'), 'Reply draft');
    await click('[data-reply="2"]');
    expect(editor('Reply in thread').value).toBe('');
    await click('[data-reply="5"]');
    expect(editor('Reply in thread').value).toBe('Reply draft');
    await click('ex-lead-feed nav button:nth-child(3)');
    expect(editor('Ask a side question').value).toBe('');
    expect(root.querySelector('ex-lead-feed')?.textContent).not.toContain('Mobile 3.2 still uses');
    await click('ex-lead-shortcuts [aria-label="Activity and history"]');
    expect(root.querySelector('ex-lead-view ex-session-chat')).not.toBeNull();
    expect(root.querySelector('ex-lead-view ex-session-chat ex-composer')).toBeNull();
    expect(root.querySelector('ex-lead-view ex-session-chat ex-agent-picker')).not.toBeNull();
    const activity = fixture.debugElement.query(By.directive(SessionChatComponent)).injector.get(SessionChatComponent);
    const send = vi.spyOn(activity.store, 'submit');
    activity.submit({ text: 'Do not route through host chat', intent: 'send', context: [] });
    expect(send).not.toHaveBeenCalled();
    await click('ex-lead-shortcuts [aria-label="Activity and history"]');
    expect(editor('Ask a side question').value).toBe('');
    await click('ex-lead-feed nav button:nth-child(1)');
    expect(editor('Message the lead').value).toBe('Main draft');
    expect(platform.feed.sent).toEqual([]);
  });

  it('mounts Terminal on first opening and retains its owner across panel switches', async () => {
    const { fixture, component, root } = setup();
    await settle(fixture);
    const terminal = () => root.querySelector('#workspace-panel-terminal ex-task-terminal');
    expect(terminal()).toBeNull();
    component.store.selectPanel('terminal'); component.panelOpen.set(true);
    await settle(fixture);
    const mounted = terminal();
    expect(mounted).not.toBeNull();
    component.store.selectPanel('changes');
    await settle(fixture);
    expect(terminal()).toBe(mounted);
    expect(mounted?.closest('[role="tabpanel"]')?.hasAttribute('inert')).toBe(true);
  });

  it('pins another task’s browser across chats, keeps writing scoped, and restores each place', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, root, component, leads, nav, intents } = mountLeadWorkspace();
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    component.store.selectPanel('code');
    leads.open('lead', { leadId: 7 });
    await settle(fixture);
    expect(nav.tool()).toBe('tasks');
    intents.openTask({ taskId: '21', tool: 'changes' }, 7);
    await settle(fixture);
    component.browserAttention();
    expect(nav.tool()).toBe('changes');
    intents.openTask({ taskId: '21', tool: 'browser' }, 7);
    await settle(fixture);
    expect(root.querySelector('ex-lead-view')).not.toBeNull();
    expect(component.codeTarget()?.taskId).toBe(21);
    expect(component.store.selected()?.sessionId).toBe(101);
    expect(nav.chatMatches()).toBe(false);
    const before = fixture.debugElement.injector.get(SessionChatDrafts).entry(component.store.selected()!);
    component.askTerminal({ scopeId: component.store.scopeId()!, taskId: 21, command: 'test', code: 1, output: 'Example' });
    expect(before.text()).toBe('');
    root.querySelector<HTMLButtonElement>('[aria-label^="Pin panel to"]')!.click();
    leads.closeMain();
    await settle(fixture);
    expect(nav.open()).toBe(true);
    expect(nav.tool()).toBe('browser');
    expect(nav.taskId()).toBe(21);
    root.querySelector<HTMLButtonElement>('[aria-label^="Unpin panel"]')!.click();
    await settle(fixture);
    expect(nav.taskId()).toBe(11);
    expect(nav.tool()).toBe('code');
    leads.open('lead', { leadId: 7 });
    await settle(fixture);
    expect([nav.taskId(), nav.tool()]).toEqual([21, 'browser']);
  });

  it('walks back and forward across a session and a lead without replaying resource actions', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { component, fixture, nav, leads, history, intents, platform } = mountLeadWorkspace();
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); component.store.selectPanel('code');
    await settle(fixture);
    leads.open('lead', { leadId: 7 }); await settle(fixture);
    intents.openTask({ taskId: '21', tool: 'changes' }, 7); await settle(fixture);
    await history.go(-1); await settle(fixture);
    expect([leads.selectedLeadId(), nav.tool()]).toEqual([7, 'tasks']);
    await history.go(-1); await settle(fixture);
    expect([leads.viewing(), component.store.selected()?.sessionId, nav.tool()]).toEqual([null, 101, 'code']);
    await history.go(1); await settle(fixture);
    expect([leads.selectedLeadId(), nav.tool()]).toEqual([7, 'tasks']);
    expect(platform.sentAnswers).toHaveLength(0);
  });

  it('opens the linked revision from lead chat beside the conversation', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, root, component, leads, nav, platform } = mountLeadWorkspace();
    const open = vi.spyOn(platform, 'taskArtefactOpen');
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    leads.open('lead', { leadId: 7 });
    await settle(fixture);

    root.querySelector<HTMLButtonElement>('ex-lead-view button.artefact-card')!.click();
    await settle(fixture);
    expect(open).toHaveBeenCalledExactlyOnceWith(component.store.scopeId(), expect.objectContaining({
      taskId: 21, id: 'retry-results', revision: 1,
    }), expect.any(String));
    expect(root.querySelector('ex-artefacts')?.textContent).toContain('200 concurrent retries');
    expect([leads.selectedLeadId(), component.store.selected()?.sessionId, nav.taskId(), nav.tool()]).toEqual([7, 101, 21, 'artefacts']);
  });

  it('rejects links to tasks outside the lead plan', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, root, leads, platform } = mountLeadWorkspace();
    const open = vi.spyOn(platform, 'taskArtefactOpen');
    await settle(fixture);
    leads.open('lead', { leadId: 7 });
    await settle(fixture);
    const chat = fixture.debugElement.query(By.directive(SessionChatComponent)).injector.get(SessionChatComponent);
    chat.openLink(taskArtefactLink({ taskId: 11, id: 'other-report', revision: 1 }));
    await settle(fixture);

    expect(root.querySelector('ex-lead-view')?.textContent).toContain('Open the task that published this artefact on its machine.');
    expect(open).not.toHaveBeenCalled();
  });

  it('renders final replies only once after silent updates, on reopening, and while inspecting work', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, root, leads, platform } = mountLeadWorkspace();
    const item = (id: string, kind: SessionChatItem['kind'], text: string): SessionChatItem => ({
      id, kind, text, toolId: null, toolName: null, toolKind: null, input: '', timestamp: '2026-12-01T10:00:00Z',
      error: false, truncated: false,
    });
    const wake = (id: string) => ({ ...item(id, 'user', 'Private lead instructions'),
      leadUpdate: { notable: false, events: [{ id: 1, kind: 'agent_message', at: '', summary: 'Private agent update' }] } });
    platform.chat.seed(901, {
      state: previewChatState(),
      items: [
        wake('quiet'), wake('quiet2'), wake('work'), item('t', 'thinking', 'Private reasoning'),
        { ...item('call', 'tool_use', ''), toolKind: 'mcp', toolName: 'mcp__elevenex__lead_board', input: 'Private input', toolId: 'read' },
        { ...item('response', 'tool_result', 'Private response'), toolId: 'read' },
        { ...item('milestone', 'assistant', 'First milestone.\n\n**Everything passed.**'), assistantPhase: 'final' },
        item('next', 'user', 'Next task'), item('next-answer', 'assistant', 'The second task is ready.'),
      ],
    });
    await settle(fixture);
    for (let pass = 0; pass < 2; pass++) {
      leads.open('lead', { leadId: 7 });
      await settle(fixture);
      const chat = root.querySelector<HTMLElement>('ex-lead-view ex-session-chat')!;
      expect(chat.querySelectorAll('ex-lead-activity')).toHaveLength(1);
      expect(chat.querySelectorAll('.timeline-row.reply')).toHaveLength(2);
      expect(chat.querySelector('.timeline-row.reply strong')?.textContent?.trim()).toBe('Everything passed.');
      expect(chat.querySelectorAll('.timeline-row.reply strong')).toHaveLength(1);
      expect(chat.textContent).toContain('First milestone');
      expect(chat.textContent).toContain('The second task is ready.');
      expect(root.querySelector('ex-lead-shortcuts [aria-label="Jump to a reply"]')?.textContent).toContain('2');
      chat.querySelector<HTMLButtonElement>('button.work')!.click();
      await settle(fixture);
      expect(chat.textContent).not.toContain('Private');
      const session = fixture.debugElement.query(By.directive(SessionChatComponent)).injector.get(SessionChatComponent);
      expect(session.chat()?.navigation().map(row => row.label)).toEqual(['2 task updates', 'Task update', 'Next task']);
      leads.closeMain(); await settle(fixture);
    }
  });

  it('invalidates both armed approvals after a revision change and prevents a cross-surface double answer', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, root, leads, intents, decisions, platform } = mountLeadWorkspace();
    await settle(fixture);
    leads.open('queue', { key: 'decision:32' }); await settle(fixture);
    const record = decisions.record(32)!;
    const queue = 'ex-decision-queue ex-decision-card';
    const footer = 'ex-review-approval';
    const arm = (area: string) => root.querySelector<HTMLButtonElement>(area + ' [data-answer="approve"]')!.click();
    const confirm = (area: string) => root.querySelector<HTMLButtonElement>(area + ' [data-confirm-approval]');
    arm(queue); arm(footer); await settle(fixture);
    const staleCard = confirm(queue)!, staleFooter = confirm(footer)!;
    expect(staleCard && staleFooter).toBeTruthy();
    const newer = { ...record, version: record.version + 1, approvalAction: { ...record.approvalAction!, target: '#1976 into stable' } };
    vi.spyOn(platform, 'decisionsGet').mockResolvedValue({ ok: true, value: newer });
    await decisions.load(32);
    await settle(fixture);
    expect(root.querySelector(queue)?.textContent).toContain('#1976 into stable');
    expect(root.querySelector(footer)?.textContent).toContain('decision changed');
    expect(confirm(queue)).toBeNull();
    expect(confirm(footer)).toBeNull();
    staleCard.click(); staleFooter.click();
    expect(platform.sentAnswers).toHaveLength(0);
    intents.reviewDecision(decisions.view(32)!);
    await settle(fixture);
    arm(queue); arm(footer); await settle(fixture);
    const currentCard = confirm(queue)!, currentFooter = confirm(footer)!;
    currentCard.click(); currentFooter.click(); currentCard.click();
    await settle(fixture);
    expect(platform.sentAnswers).toHaveLength(1);
    expect(platform.sentAnswers[0]).toMatchObject({ decisionId: 32, expectedVersion: newer.version, choice: 'approve' });
  });

  it('opens approval evidence without answering and sends the current note only on the named footer action', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, root, leads, nav, intents, decisions, platform } = mountLeadWorkspace();
    await settle(fixture);
    leads.open('queue', { key: 'decision:32' }); await settle(fixture);
    const decision = decisions.view(32)!;
    intents.editNote(decision, 'Ship after the rollout window.');
    intents.reviewDecision(decision); await settle(fixture);
    expect([leads.viewing()?.kind, nav.taskId(), nav.tool()]).toEqual(['queue', 21, 'changes']);
    expect(platform.sentAnswers).toEqual([]);
    const approve = root.querySelector<HTMLButtonElement>('ex-review-approval button')!;
    expect(approve.textContent).toContain('Merge #1931');
    expect(approve.disabled).toBe(false);
    approve.click(); await settle(fixture);
    expect(platform.sentAnswers).toHaveLength(0);
    const confirm = root.querySelector<HTMLButtonElement>('ex-review-approval [data-confirm-approval]')!;
    expect(confirm.textContent).toContain('Merge #1931');
    confirm.click(); confirm.click();
    await settle(fixture);
    expect(platform.sentAnswers).toHaveLength(1);
    expect(platform.sentAnswers[0]).toMatchObject({ decisionId: 32, expectedVersion: decision.version, note: 'Ship after the rollout window.' });
  });

  it('keeps the separate review action in the Changes panel', async () => {
    const open = vi.fn(async () => undefined);
    const { fixture, component, root } = setup(undefined, undefined, open);
    await settle(fixture);
    const task = root.querySelector('[data-task-id="11"]')!;
    expect(task.querySelector('header button[aria-label^="Review changes in"]')).toBeNull();

    await component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    component.reviewWorkingTree();
    await settle(fixture);
    const action = root.querySelector<HTMLButtonElement>('ex-session-chat-review button[aria-label="Open in a new window"]')!;
    action.click();
    expect(open).toHaveBeenCalledExactlyOnceWith(component.store.scopeId(), expect.objectContaining({
      taskId: 11, comparison: 'uncommitted',
    }));
  });

  it('retains the selected Changes review through an inert closing slide, then disposes it', async () => {
    const {fixture,component,root}=setup(); await settle(fixture);
    component.store.selectSession({taskId:'11',sessionId:'101'}); await settle(fixture);
    const selected=component.store.selected(); if (!selected) throw new Error('Session was not selected');
    component.review({...selected,turnId:'turn-one'}); component.wideReview.set(true); await settle(fixture);
    const review=root.querySelector('ex-session-chat-review'); expect(review).not.toBeNull();
    const panel=root.querySelector<HTMLElement>('ex-app-shell .panel'); if (!panel) throw new Error('Panel was not mounted');
    let finish!: () => void;
    const finished=new Promise<void>(resolve=>{finish=resolve;});
    Object.defineProperty(panel,'getAnimations',{value:()=>[{transitionProperty:'width',finished}]});
    component.closePanel(); await settle(fixture);
    await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
    expect(root.querySelector('ex-session-chat-review')).toBe(review);
    expect(panel.hasAttribute('inert')).toBe(true);
    finish(); await Promise.resolve(); await settle(fixture);
    expect(root.querySelector('ex-session-chat-review')).toBeNull();
  });

  it('routes the selected Changes row to Code as a literal path on the current task', async () => {
    const { fixture, component, platform, root } = setup();
    const path = '/outside/notes%20#L2.md';
    vi.spyOn(platform, 'sessionChatChanges').mockImplementation(async (_scope, input) => ({
      ok: true, value: { turnId: input.turnId, revision: 'a'.repeat(64), offset: 0,
        files: [{ path, status: 'M', add: 1, del: 0 }], total: 1, nextOffset: null, content: null },
    }));
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    const selected = component.store.selected()!;
    const review = { ...selected, turnId: 'turn-one' };
    component.review(review);
    await settle(fixture);
    const open = root.querySelector<HTMLButtonElement>(`button[aria-label="Open ${path} in Code"]`);
    expect(open).not.toBeNull();
    open?.click();
    expect(component.codeFile()).toEqual({
      scopeId: selected.scopeId, taskId: selected.taskId, file: { path, fromChanges: true },
    });
    expect(component.panel()).toBe('code');
    expect(component.wideReview()).toBe(true);

    component.store.selectSession({ taskId: '12', sessionId: '103' });
    await settle(fixture);
    component.openCode(review, path);
    expect(component.codeFile()).toBeNull();
  });

  it('loads navigation and the task header, retaining a read-only view behind Home', async () => {
    const { fixture, component, root } = setup();
    await settle(fixture);
    expect(component.store.projects()).toHaveLength(2);
    expect(root.querySelector('ex-title-bar')).toBeNull();
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    expect(root.querySelector('ex-workspace-task-header')).not.toBeNull();
    expect(root.querySelector('ex-chat')).not.toBeNull();
    expect(root.querySelector('ex-composer')).not.toBeNull();
    expect(root.querySelector('textarea')).not.toBeNull();
    expect(root.querySelector('ex-agent-picker button.trigger')?.getAttribute('aria-label')).toContain('Codex');
    fixture.componentRef.setInput('active', false);
    await settle(fixture);
    expect(component.store.selected()?.sessionId).toBe(101);
    expect(component.store.projects()).toHaveLength(2);
    expect(root.hasAttribute('inert')).toBe(true);
  });

  it('restores Apps across session and task switches and falls back only after a current empty read', async () => {
    const { fixture, component, platform, root } = setup();
    const readRevision = platform.workspaceRevision.bind(platform);
    vi.spyOn(platform, 'workspaceRevision').mockImplementation(async () => {
      const result = await readRevision();
      return result.ok ? { ok: true, value: { ...result.value, taskApps: true } } : result;
    });
    let runs: readonly TaskAppRun[] = [];
    const proposal: TaskAppRun = {
      taskId: 11, runId: 'demo', name: 'Dev app', status: 'requested', mode: 'native', startedAt: 1,
      pendingLaunch: { executable: 'pnpm', args: ['dev'] },
    };
    const operations = {
      taskAppsRead: vi.fn(async (_scope: string, task: number): Promise<BackendResult<readonly TaskAppRun[]>> => ({ ok: true, value: task === 11 ? runs : [] })),
      taskAppApprove: async () => { runs = [{ ...proposal, status: 'running' }]; return { ok: true, value: undefined }; },
      taskAppStop: async () => { runs = [{ ...proposal, status: 'exited' }]; return { ok: true, value: undefined }; },
    };
    Object.assign(platform, operations);
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    expect(operations.taskAppsRead).not.toHaveBeenCalled();
    component.togglePanel();
    await settle(fixture);
    const appsTab = () => root.querySelector<HTMLButtonElement>('[data-panel-tool="apps"]');
    expect(appsTab()).toBeNull();

    const selected = component.store.selected()!;
    runs = [proposal];
    let finishLaunchRead!: (result: BackendResult<readonly TaskAppRun[]>) => void;
    operations.taskAppsRead.mockImplementationOnce(() => new Promise(resolve => { finishLaunchRead = resolve; }));
    component.store.openApp({ ...selected, runId: proposal.runId });
    await settle(fixture);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('ex-task-apps [role="status"]')?.textContent).toContain('Loading apps');
    finishLaunchRead({ ok: true, value: runs });
    await settle(fixture);
    root.querySelector<HTMLButtonElement>('[aria-label="App launch request"] button[data-variant=primary]')!.click();
    await settle(fixture);
    expect(root.querySelector('ex-task-apps .app-status')?.textContent).toContain('Running');

    const stop = root.querySelector<HTMLButtonElement>('ex-task-apps button[aria-label="Stop app"]')!;
    stop.focus();
    stop.click();
    await settle(fixture);
    expect(appsTab()).toBeNull();
    expect(component.panel()).toBe('changes');
    expect(component.panelOpen()).toBe(true);
    expect(document.activeElement).toBe(root.querySelector('[data-panel-tool="changes"]'));

    runs = [{ ...proposal, status: 'running' }];
    component.store.openApp({ ...selected, runId: proposal.runId });
    await settle(fixture);
    root.querySelector<HTMLButtonElement>('[data-panel-tool="changes"]')!.click();
    await settle(fixture);
    appsTab()!.click();
    await settle(fixture);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    const readCount = operations.taskAppsRead.mock.calls.length;
    component.store.selectSession({ taskId: '11', sessionId: '102' });
    await settle(fixture);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    expect(operations.taskAppsRead).toHaveBeenCalledTimes(readCount);

    let finishOtherTask!: (result: BackendResult<readonly TaskAppRun[]>) => void;
    operations.taskAppsRead.mockImplementationOnce(() => new Promise(resolve => { finishOtherTask = resolve; }));
    component.store.selectSession({ taskId: '12', sessionId: '103' });
    await settle(fixture);
    expect(appsTab()).toBeNull();
    expect(component.panel()).toBe('changes');
    expect(root.querySelector('ex-task-apps .app-status')).toBeNull();

    let finishReturn!: (result: BackendResult<readonly TaskAppRun[]>) => void;
    operations.taskAppsRead.mockImplementationOnce(() => new Promise(resolve => { finishReturn = resolve; }));
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    expect(operations.taskAppsRead).toHaveBeenLastCalledWith(selected.scopeId, 11);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('ex-task-apps .app-status')?.textContent).toContain('Dev app: Running');
    finishOtherTask({ ok: true, value: [] });
    await settle(fixture);
    expect(appsTab()?.getAttribute('aria-pressed')).toBe('true');
    runs = [];
    finishReturn({ ok: true, value: runs });
    await settle(fixture);
    expect(appsTab()).toBeNull();
    expect(component.panel()).toBe('changes');
  });

  for (const dispose of [false, true]) it(`prepares navigation while inert and ${dispose ? 'cancels its paint notification on destruction' : 'acknowledges the paint boundary'}`, async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++nextFrame, callback); return nextFrame; });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
    const { fixture, component, root } = setup();
    fixture.componentRef.setInput('active', false);
    fixture.componentRef.setInput('preparing', true);
    const prepared = vi.fn(); component.prepared.subscribe(prepared);
    await settle(fixture);
    expect(component.store.projects()).toHaveLength(2);
    expect(root.hasAttribute('inert')).toBe(true);
    expect(prepared).not.toHaveBeenCalled();
    const firstPaint = [...frames.entries()];
    for (const [id, callback] of firstPaint) { frames.delete(id); callback(0); }
    expect(prepared).not.toHaveBeenCalled();
    if (dispose) { fixture.destroy(); expect(cancel).toHaveBeenCalled(); }
    for (const callback of [...frames.values()]) callback(16);
    if (dispose) expect(prepared).not.toHaveBeenCalled();
    else {
      expect(prepared).toHaveBeenCalledExactlyOnceWith({ machineId: 'local', generation: 0 });
      frames.clear();
      fixture.componentRef.setInput('generation', 1);
      await settle(fixture);
      for (const [id, callback] of [...frames.entries()]) { frames.delete(id); callback(32); }
      for (const callback of [...frames.values()]) callback(48);
      expect(prepared).toHaveBeenLastCalledWith({ machineId: 'local', generation: 1 });
      expect(prepared).toHaveBeenCalledTimes(2);
    }
  });

  it('opens wider review with its shortcut and restores the main region with Escape', async () => {
    const { fixture, component, root } = setup();
    await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', ctrlKey: true, shiftKey: true, bubbles: true }));
    await settle(fixture);
    expect(component.panelOpen()).toBe(true);
    expect(component.wideReview()).toBe(true);
    expect(root.querySelector('main')?.hasAttribute('inert')).toBe(true);
    root.querySelector('ex-app-shell')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle(fixture);
    expect(component.wideReview()).toBe(false);
    expect(root.querySelector('main')?.hasAttribute('inert')).toBe(false);
    component.closePanel();
    await settle(fixture);
    expect(root.querySelector('.panel')?.hasAttribute('inert')).toBe(true);
  });

  it('reopens Overview on the same machine and resumes the saved coding conversation without storing the search', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, platform, store, click, root } = mountOverview();
    await settle(fixture);
    await store.selectProject('1');
    store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    await click('[aria-label="Overview"]');
    const search = root.querySelector<HTMLInputElement>('[data-overview-search]')!;
    search.value = 'do not persist this';
    search.dispatchEvent(new Event('input'));
    await settle(fixture);
    fixture.destroy();
    const saved = (await platform.environmentStatus()).context;
    expect(saved.workspace?.destination).toEqual({ kind: 'overview' });
    expect(JSON.stringify(saved)).not.toContain(search.value);
    const reopened = mountWorkspace();
    await settle(reopened.fixture);
    expect(reopened.component.store.overviewOpen()).toBe(true);
    expect(reopened.root.querySelector<HTMLInputElement>('[data-overview-search]')?.value).toBe('');
    reopened.root.querySelector<HTMLButtonElement>('[data-overview-resume]')!.click();
    await settle(reopened.fixture);
    expect(reopened.component.store.selected()?.sessionId).toBe(101);
    expect(platform.sentChatActions).toEqual([]);
  });

  it('restores a verified public thread across relaunch and never records a side question or the editor', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, platform, component, root } = mountLeadWorkspace();
    platform.seedThreads();
    await settle(fixture);
    await component.store.selectProject('1');
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    root.querySelector<HTMLButtonElement>('[data-focus-key="lead:7"]')!.click();
    await settle(fixture);
    root.querySelector<HTMLButtonElement>('[data-reply="5"]')!.click();
    await settle(fixture);
    const editor = root.querySelector<HTMLTextAreaElement>('.thread-pane textarea')!;
    editor.value = 'An unfinished reply';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(fixture);
    fixture.destroy();
    const saved = (await platform.environmentStatus()).context;
    expect(saved.workspace?.destination).toEqual({ kind: 'lead', projectId: 1, leadId: 7, rootId: 5 });
    expect(JSON.stringify(saved)).not.toContain('An unfinished reply');
    const messages = vi.spyOn(platform, 'leadMessages');
    const reopened = mountWorkspace();
    await settle(reopened.fixture);
    expect(messages).toHaveBeenCalledWith(expect.any(String), { leadId: 7, rootId: 5, view: 'main', limit: 1 });
    expect(reopened.fixture.debugElement.injector.get(LeadsStore).viewing()).toMatchObject({ leadId: 7, destination: { rootId: 5 } });
    await settle(reopened.fixture);
    expect(reopened.root.querySelector<HTMLTextAreaElement>('.thread-pane textarea')?.value).toBe('');
    reopened.root.querySelector<HTMLButtonElement>('ex-lead-feed nav button:nth-child(3)')!.click();
    await settle(reopened.fixture);
    reopened.fixture.destroy();
    expect((await platform.environmentStatus()).context.workspace?.destination).toBeUndefined();
    expect(platform.feed.sent).toEqual([]);
    expect(platform.sentAnswers).toEqual([]);
  });

  it('falls back to the coding session for a missing or private root or a disabled Leads preference', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, platform, component } = mountLeadWorkspace();
    platform.seedThreads();
    await settle(fixture);
    await component.store.selectProject('1');
    component.store.selectSession({ taskId: '11', sessionId: '101' });
    await settle(fixture);
    fixture.destroy();
    const context = (await platform.environmentStatus()).context;
    const messages = vi.spyOn(platform, 'leadMessages');
    for (const [enabled, rootId] of [['on', 9999], ['on', 11], ['off', 5]] as const) {
      const stale = { ...context, workspace: { ...context.workspace!, destination: { kind: 'lead', projectId: 1, leadId: 7, rootId } as const } };
      TestBed.inject(LeadsPreferenceService).set(enabled);
      await platform.saveEnvironmentContext(stale, { kind: 'local' });
      messages.mockClear();
      const reopened = mountWorkspace();
      await settle(reopened.fixture);
      expect(reopened.component.store.selected()?.sessionId).toBe(101);
      expect(reopened.root.querySelector('ex-lead-view')).toBeNull();
      expect(messages).toHaveBeenCalledTimes(enabled === 'on' ? 1 : 0);
      if (enabled === 'on') expect(messages).toHaveBeenCalledWith(expect.any(String), { leadId: 7, view: 'main', rootId, limit: 1 });
      reopened.fixture.destroy();
    }
  });

  it('lets explicit navigation supersede a delayed public lead relaunch check', async ({ onTestFinished }) => {
    onTestFinished(() => localStorage.removeItem('elevenex.leads.enabled'));
    const { fixture, platform, store, click } = mountOverview();
    await settle(fixture);
    await store.selectProject('1');
    await settle(fixture);
    await click('[data-focus-key="lead:7"]');
    const saved = (await platform.environmentStatus()).context;
    expect(saved.workspace?.destination).toEqual({ kind: 'lead', projectId: 1, leadId: 7 });
    fixture.destroy();
    await platform.saveEnvironmentContext(saved, { kind: 'local' });
    const detail = await platform.leadsGet('scope', 7);
    let finish!: () => void;
    const read = vi.spyOn(platform, 'leadsGet').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(detail); }));
    const reopened = mountWorkspace();
    await settle(reopened.fixture);
    expect(read).toHaveBeenCalled();
    await reopened.component.store.selectProject('3');
    finish();
    await settle(reopened.fixture);
    expect(reopened.component.store.activeProject()).toBe('3');
    expect(reopened.root.querySelector('ex-lead-view')).toBeNull();
    expect(reopened.component.store.loading()).toBe(false);
  });

  it('resumes the project, conversation and panel after recreating the workspace, and keeps each backend separate', async () => {
    const { fixture, component, platform } = setup();
    await settle(fixture);
    await component.store.selectProject('1');
    component.store.selectSession({ taskId: '11', sessionId: '102' });
    component.store.selectPanel('browser'); component.panelOpen.set(true);
    await settle(fixture);
    fixture.destroy();
    const reopened = TestBed.createComponent(MachineWorkspaceComponent);
    reopened.componentRef.setInput('machine', { id: 'local', name: 'This Mac', kind: 'local', conn: 'live' });
    reopened.componentRef.setInput('active', true);
    await settle(reopened);
    const owner = reopened.componentInstance;
    expect(owner.store.activeProject()).toBe('1');
    expect(owner.store.selected()?.sessionId).toBe(102);
    expect(owner.panel()).toBe('browser'); expect(owner.panelOpen()).toBe(true);

    const host = await platform.saveRemoteHost({ name: 'Other backend', host: 'dev' });
    await platform.selectEnvironment({ kind: 'remote', hostId: host.id }); platform.ready();
    reopened.componentRef.setInput('machine', { id: host.id, name: host.name, kind: 'ssh', conn: 'live' });
    await settle(reopened);
    expect(owner.store.selected()).toBeNull(); expect(owner.panelOpen()).toBe(false);
    await owner.store.selectProject('2'); owner.store.selectSession({ taskId: '13', sessionId: '104' });
    owner.store.selectPanel('changes'); owner.panelOpen.set(true); owner.wideReview.set(true);
    await settle(reopened);
    await platform.selectEnvironment({ kind: 'local' });
    reopened.componentRef.setInput('machine', { id: 'local', name: 'This Mac', kind: 'local', conn: 'live' });
    await settle(reopened);
    expect(owner.store.selected()?.sessionId).toBe(102);
    expect(owner.panel()).toBe('browser'); expect(owner.wideReview()).toBe(false);
    await platform.selectEnvironment({ kind: 'remote', hostId: host.id }); platform.ready();
    reopened.componentRef.setInput('machine', { id: host.id, name: host.name, kind: 'ssh', conn: 'live' });
    await settle(reopened);
    expect(owner.store.activeProject()).toBe('2'); expect(owner.store.selected()?.sessionId).toBe(104);
    expect(owner.panel()).toBe('changes'); expect(owner.wideReview()).toBe(true);
    expect((reopened.nativeElement as HTMLElement).querySelector('main')?.hasAttribute('inert')).toBe(true);
    expect(document.activeElement?.closest('ex-workspace-panels')).not.toBeNull();
    owner.closePanel(); await settle(reopened); reopened.destroy();
    const closed = TestBed.createComponent(MachineWorkspaceComponent);
    closed.componentRef.setInput('machine', { id: host.id, name: host.name, kind: 'ssh', conn: 'live' });
    closed.componentRef.setInput('active', true);
    await settle(closed);
    expect(closed.componentInstance.panelOpen()).toBe(false);
    expect(closed.componentInstance.wideReview()).toBe(false);
  });

  it('shows project onboarding over inert shell regions and surfaces a read failure with recovery', async () => {
    const { fixture, component, platform, root } = setup();
    await settle(fixture);
    platform.empty();
    await settle(fixture);
    expect(root.querySelector('ex-workspace-onboarding')).not.toBeNull();
    expect(root.querySelector('.workspace-frame')?.hasAttribute('inert')).toBe(true);
    platform.failure();
    await settle(fixture);
    expect(component.store.error()).toBeTruthy();
    expect(root.textContent).toContain('Workspace unavailable');
    platform.recoverWorkspace();
    await settle(fixture);
    expect(root.querySelector('ex-workspace-onboarding')).not.toBeNull();
  });
  it('stages terminal context only in the matching selected conversation and never sends it', async () => {
    const { fixture, component, platform } = setup(); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    const selected = component.store.selected()!;
    const entry = fixture.debugElement.injector.get(SessionChatDrafts).entry(selected);
    entry.setText('Keep this writing.');
    const question = { scopeId: selected.scopeId, taskId: selected.taskId, command: 'npm test', code: 7, output: 'failure context' };
    component.askTerminal({ ...question, scopeId: 'stale-scope' });
    expect(entry.text()).toBe('Keep this writing.');
    component.askTerminal(question); await settle(fixture);
    expect(entry.text()).toContain('Keep this writing.'); expect(entry.text()).toContain('failure context');
    expect(platform.sentChatActions).toHaveLength(0);
  });

  it.each(['reply', 'throw'])('opens a newly selected terminal service during an earlier launch and ignores its failed %s', async mode => {
    const pending: { resolve: (reply: BackendResult<{ readonly accepted: true }>) => void; reject: (error: Error) => void }[] = [];
    const open = vi.fn<ElevenexBridge['taskTerminalOpenPort']>(() => new Promise((resolve, reject) => { pending.push({ resolve, reject }); }));
    const { fixture, component } = setup(open); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    const selected = component.store.selected()!;
    const first = { scopeId: selected.scopeId, taskId: selected.taskId, terminalId: 1, port: 3000 };
    const second = { ...first, terminalId: 2, port: 4000 };
    component.openTerminalPort(first);
    component.openTerminalPort(second);
    expect(open).toHaveBeenCalledTimes(2);
    if (mode === 'throw') pending[0]!.reject(new Error('Earlier failure'));
    else pending[0]!.resolve({ ok: false, error: { code: 'transport', message: 'Earlier failure' } });
    await settle(fixture);
    expect(component.terminalBrowserBusy()).toBe(true);
    expect(component.terminalBrowserError()).toBe('');
    pending[1]!.resolve({ ok: true, value: { accepted: true } }); await settle(fixture);
    expect(component.terminalBrowserBusy()).toBe(false);
    expect(component.selectedTerminalBrowser()).toBe(second);
  });

  it('opens the external browser once, keeps Terminal visible and exposes its actual forwarded address', async () => {
    let finish!: (reply: BackendResult<{ readonly accepted: true; readonly url?: string }>) => void;
    const open = vi.fn<ElevenexBridge['taskTerminalOpenPort']>(() => new Promise(resolve => { finish = resolve; }));
    const { fixture, component } = setup(open); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    component.store.selectPanel('terminal'); component.panelOpen.set(true);
    const selected = component.store.selected()!;
    const intent = { scopeId: selected.scopeId, taskId: selected.taskId, terminalId: 1, port: 4200 };
    component.openTerminalPort(intent);
    component.openTerminalPort({ ...intent });
    expect(open).toHaveBeenCalledExactlyOnceWith(selected.scopeId, { taskId: selected.taskId, terminalId: 1, port: 4200 });
    expect(component.panel()).toBe('terminal'); expect(component.panelOpen()).toBe(true);
    expect(component.terminalBrowserState()?.busy).toBe(true);
    finish({ ok: true, value: { accepted: true, url: 'http://127.0.0.1:24567/app/' } });
    await settle(fixture);
    expect(component.terminalBrowserState()).toEqual({ terminalId: 1, port: 4200, busy: false, error: '', url: 'http://127.0.0.1:24567/app/' });
    component.store.selectSession({ taskId: '13', sessionId: '104' }); await settle(fixture);
    expect(component.terminalBrowserState()).toBeNull();
  });

  it('copies the resolved forwarded URL without opening the browser, with failure and retry feedback', async () => {
    const open = vi.fn<ElevenexBridge['taskTerminalOpenPort']>();
    const copy = vi.fn<ElevenexBridge['taskTerminalCopyPort']>(async () => ({ ok: true, value: { accepted: true, url: 'https://127.0.0.1:24567/app/' } }))
      .mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Could not copy the URL.' } });
    const { fixture, component } = setup(open, copy); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    const selected = component.store.selected()!;
    const intent = { scopeId: selected.scopeId, taskId: selected.taskId, terminalId: 1, port: 4200 };
    component.openTerminalPort(intent, true);
    expect(component.terminalBrowserState()?.copyBusy).toBe(true);
    component.openTerminalPort({ ...intent }, true);
    await settle(fixture);
    expect(copy).toHaveBeenCalledExactlyOnceWith(selected.scopeId, { taskId: selected.taskId, terminalId: 1, port: 4200 });
    expect(open).not.toHaveBeenCalled();
    expect(component.terminalBrowserState()?.copied).toBeUndefined();
    expect(component.terminalBrowserState()?.error).toContain('Could not copy');
    component.openTerminalPort({ ...intent }, true); await settle(fixture);
    expect(component.terminalBrowserState()).toMatchObject({ copied: true, busy: false, error: '', url: 'https://127.0.0.1:24567/app/' });
    expect(open).not.toHaveBeenCalled();
  });

  it('ignores late copy feedback after switching tasks', async () => {
    let finish!: (reply: Awaited<ReturnType<ElevenexBridge['taskTerminalCopyPort']>>) => void;
    const resolve = vi.fn<ElevenexBridge['taskTerminalCopyPort']>(() => new Promise(done => { finish = done; }));
    const { fixture, component } = setup(undefined, resolve); await settle(fixture);
    component.store.selectSession({ taskId: '11', sessionId: '101' }); await settle(fixture);
    const selected = component.store.selected()!;
    component.openTerminalPort({ scopeId: selected.scopeId, taskId: selected.taskId, terminalId: 1, port: 4200 }, true);
    component.store.selectSession({ taskId: '13', sessionId: '104' }); await settle(fixture);
    finish({ ok: true, value: { accepted: true, url: 'http://127.0.0.1:24567/' } }); await settle(fixture);
    expect(component.terminalCopied()).toBe(false); expect(component.terminalBrowserState()).toBeNull();
  });

});
