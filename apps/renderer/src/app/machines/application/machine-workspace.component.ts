import { TaskAppsComponent } from '../../task-apps';
import { ArtefactsComponent, artefactPartLabel } from '../../artefacts';
import { ArtefactStore } from '../../artefacts/artefact-store';
import { CodePanelComponent } from '../../code';
import { isTaskArtefactFilePath, isTaskArtefactPart, taskArtefactMarkdownLink, type TaskArtefactAddress, type CodeTarget, type CodeFileIntent } from '@elevenex/shared';
import type { TaskBrowserWindowContext } from '@elevenex/shared';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, afterRenderEffect, computed, effect, inject, input, linkedSignal, output, signal, untracked, viewChild } from '@angular/core';
import { TaskBrowserComponent, type BrowserComposerIntent } from '../../task-browser';
import { TaskTerminalComponent, type TerminalQuestion, type TerminalBrowserState } from '../../task-terminal';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import type { TerminalBrowserIntent } from '@elevenex/shared';
import { jumpHome, settleMark, type CreateProjectIntent } from '../../projects';
import { AppShellComponent } from '../../shell/app-shell.component';
import { AutoHeightDirective, ButtonComponent, FoldComponent, IconComponent, SkeletonComponent, StatusGlyphComponent } from '../../ui';
import { WorkspacePanelsComponent } from '../../workbench/workspace-panels.component';
import { PANEL_TOOLS, PanelToolPreferences, PanelToolRailComponent, PanelTargetPickerComponent, PanelTargetStripComponent, PanelCommandPaletteComponent,
  type PanelCommandAction, type PanelPlace, type PanelTool, type PanelToolItem } from '../../workbench/panel-navigation';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { WorkspacePanelNavigation } from '../../workspace/workspace-panel-navigation';
import { WorkspaceToolAccess } from '../../workspace/workspace-tool-access';
import { WorkspacePanelHistory } from '../../workspace/workspace-panel-history';
import { WorkspaceOverviewComponent, WorkspaceOverviewNavigation, WorkspaceOverviewStore, type WorkspaceOverviewTarget } from '../../workspace';
import { workspaceTaskStage } from '../../workspace/workspace.models';
import { IconButtonComponent } from '../../ui';
import { LeadToolsComponent, type LeadToolOpen } from '../../leads/lead-tools';
import { ReviewApprovalComponent } from '../../leads/application/review-approval.component';
import { ReviewViewedFiles } from '../../task-review/review-viewed-files';
import { WorkspaceDialogsComponent, WorkspaceNavigationComponent, WorkspaceOnboardingComponent, WorkspaceProjectRailComponent, WorkspaceStore, WorkspaceTaskSetupComponent, WorkspaceTaskHeaderComponent, workspaceTaskSignal } from '../../workspace';
import { OpensWhenBackComponent, type Machine } from '../index';
import { SessionChatReviewComponent, type ChatReviewTarget } from '../../session-chat/session-chat-review.component';
import { SessionChatComponent, type AgentChatFocus } from '../../session-chat/session-chat.component';
import type { AgentWorkIntent } from '../../conversation';
import type { SessionAgentReference } from '@elevenex/shared';
import type { ChatSelection } from '../../session-chat/session-chat.store';
import { WorkspaceWritingJournal } from '../../workspace/workspace-writing-journal';
import { SessionChatOutbox } from '../../session-chat/session-chat-outbox';
import { SessionChatDrafts } from '../../session-chat/session-chat-drafts';
import { SessionChatClient } from '../../backend/session-chat-client.service';
import { LeadsStore } from '../../leads/application/leads.store';
import { LeadFeedStore } from '../../leads/application/lead-feed.store';
import { DecisionsStore } from '../../leads/application/decisions.store';
import { LeadsWorkspace } from '../../leads/application/leads-workspace';
import { LeadNotifier } from '../../leads/application/lead-notifier';
import { WorkStartController } from '../../leads/application/work-start.controller';
import { LeadViewComponent } from '../../leads/application/lead-view.component';
import { LeadPanelComponent } from '../../leads/application/lead-panel.component';
import { LeadMoveReceiptComponent, LeadOwnerLineComponent } from '../../leads/application/lead-ownership.component';
import { DecisionQueueViewComponent } from '../../leads/application/decision-queue-view.component';
import { WorkStartViewComponent } from '../../leads/application/work-start-view.component';
import type { SourceTarget } from '../../leads';

/** Connected workspace lifetime. The machine owner retains chrome and transport recovery. */
@Component({
  selector: 'ex-machine-workspace',
  providers: [WorkspaceStore, WorkspaceOverviewStore, WorkspaceOverviewNavigation, ArtefactStore, SessionChatDrafts, SessionChatClient, SessionChatOutbox, WorkspaceWritingJournal, LeadsStore, LeadFeedStore, DecisionsStore, LeadsWorkspace, LeadNotifier, WorkStartController, PanelToolIntents, WorkspacePanelNavigation, WorkspaceToolAccess, WorkspacePanelHistory, ReviewViewedFiles],
  imports: [WorkspaceOverviewComponent, LeadViewComponent, LeadPanelComponent, LeadOwnerLineComponent, LeadMoveReceiptComponent, DecisionQueueViewComponent, WorkStartViewComponent, TaskAppsComponent, ArtefactsComponent, CodePanelComponent, TaskBrowserComponent, TaskTerminalComponent, OpensWhenBackComponent, SessionChatReviewComponent, SessionChatComponent, AppShellComponent, AutoHeightDirective, ButtonComponent, FoldComponent, IconComponent, SkeletonComponent, StatusGlyphComponent, WorkspacePanelsComponent, WorkspaceProjectRailComponent, WorkspaceNavigationComponent, WorkspaceTaskHeaderComponent, WorkspaceDialogsComponent, WorkspaceOnboardingComponent, WorkspaceTaskSetupComponent, LeadToolsComponent, ReviewApprovalComponent, PanelToolRailComponent, PanelTargetPickerComponent, PanelTargetStripComponent, PanelCommandPaletteComponent, IconButtonComponent],
  templateUrl: './machine-workspace.component.html',
  styleUrl: './machine-workspace.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(window:keydown)': 'shortcut($event)', '[attr.inert]': 'active() ? null : ""' },
})
export class MachineWorkspaceComponent {
  readonly machine = input.required<Machine>();
  readonly active = input(false);
  readonly reconnectAction = input('Try now');
  /** Prepare scoped reads behind inert Home while the selected machine gets ready. */
  readonly preparing = input(false);
  readonly generation = input(0);
  readonly prepared = output<{ readonly machineId: string; readonly generation: number }>();
  readonly changeRequested = output<void>();
  readonly reconnectRequested = output<void>();
  readonly desktopSessionRequested = output<void>();
  readonly store = inject(WorkspaceStore);
  protected readonly leads = inject(LeadsStore);
  /** Lead, queue or WorkStart replaces the session chat while it belongs to the current scope. */
  protected readonly leadsMain = this.leads.viewing;
  protected readonly access = inject(WorkspaceToolAccess);
  protected readonly history = inject(WorkspacePanelHistory);
  protected readonly workNavigation = inject(WorkspaceOverviewNavigation);
  protected readonly conversationActive = computed(() => this.active() && !this.store.overviewOpen());
  private readonly conversation = viewChild<ElementRef<HTMLElement>>('conversation');
  private returnFocus?: HTMLElement;
  private readonly toolPreferences = inject(PanelToolPreferences);
  protected readonly nav = this.access.nav;
  private readonly panelIntents = inject(PanelToolIntents);
  protected readonly leadsModel = inject(LeadsWorkspace);
  private readonly workStart = inject(WorkStartController);
  protected readonly leadNotifier = inject(LeadNotifier);
  readonly panel = this.nav.tool;
  readonly panelTask = this.nav.task;
  readonly codeTarget = this.access.target;
  protected readonly panelSession = this.access.chat;
  protected readonly readyTargetId = computed(() => this.panelTask()?.state === 'ready' ? this.panelTask()?.id ?? null : null);
  protected readonly pickerTargets = computed(() => {
    const roster = this.nav.leadTargets();
    return roster.length > 1 && roster.some(row => row.id === this.nav.taskId()) ? roster : this.nav.targets();
  });
  protected readonly showStrip = computed(() => this.nav.leadTargets().length > 1 && this.panel() !== 'tasks');
  protected readonly overview = computed(() => this.nav.combined() || this.panel() !== 'tasks' && !this.panelTask());
  protected readonly palette = signal<'all' | 'recent' | null>(null);
  private afterPalette?: 'overview' | 'resume' | 'back' | 'forward';
  protected readonly splitPlan = linkedSignal({ source: this.nav.mainLead, computation: () => false });
  openSessionDecision(): void {
    const decisionId = this.leadsModel.selectedSessionLead()?.decisionId;
    if (decisionId != null) this.leads.open('queue', { key: 'decision:' + decisionId });
  }
  /** Lifecycle of the open session's workspace while it isn't simply ready. */
  protected readonly workspaceNotice = computed(() => { const task = this.store.selectedTask(); return task ? workspaceTaskSignal(task) : null; });
  readonly outbox = inject(SessionChatOutbox);
  readonly writingJournal = inject(WorkspaceWritingJournal);
  readonly browserWindowContext = computed<TaskBrowserWindowContext | null>(() => {
    const task = this.panelTask(); if (!task) return null;
    const project = this.store.projects().find(project => project.id === String(task.projectId));
    return {
      taskName: task.name,
      projectName: task.projectName ?? project?.name ?? '',
      ...(project?.logo ? { projectImage: project.logo } : {}),
      branchName: task.branchName,
      stage: workspaceTaskStage(task),
      hue: project?.hue ?? 'steel',
      machineName: this.machine().name,
    };
  });
  readonly panelOpen = this.store.panelOpen;
  protected readonly terminalVisible = computed(() => this.active() && this.nav.open() && this.panel() === 'terminal' && !this.nav.combined());
  readonly wideReview = this.store.wideReview;
  protected readonly artefacts = inject(ArtefactStore);
  private readonly shell = viewChild(AppShellComponent);
  private readonly stripElement = viewChild(PanelTargetStripComponent, { read: ElementRef<HTMLElement> });
  protected readonly reviewWidth = signal<number | undefined>(undefined);
  protected readonly artefactNotice = signal('');
  protected readonly copiedArtefactCode = signal<string | null>(null);
  private artefactCopyTimer?: ReturnType<typeof setTimeout>;
  protected readonly taskApps = viewChild(TaskAppsComponent);
  private readonly taskTerminal = viewChild(TaskTerminalComponent);
  protected readonly mac = inject(ELEVENEX_BRIDGE).platform === 'darwin';
  protected readonly appsVisible = computed(() => this.store.taskAppsAvailable() &&
    (this.nav.mainLead() !== null || this.panel() === 'apps' || !!this.taskApps()?.hasActiveApp()));
  protected readonly tools = computed<readonly PanelToolItem[]>(() => {
    const entries = this.nav.entries(), ready = entries.filter(row => row.stage === 'ready').length;
    const tools = PANEL_TOOLS.filter(item => (item.id !== 'tasks' || this.nav.mainLead() !== null) &&
      (item.id !== 'artefacts' || this.store.taskArtefactsAvailable()) && (item.id !== 'apps' || this.appsVisible()));
    return tools.map(item => {
      if (item.id === 'changes' && ready) return { ...item, badge: { count: ready, tone: 'review', label: ready + ' ready for review' } };
      if (item.id === 'tasks') {
        const count = this.leadsModel.decisions.open().filter(row => row.leadId === this.nav.mainLead()).length;
        if (count) return { ...item, badge: { count, tone: 'attention', label: count + (count === 1 ? ' decision' : ' decisions') } };
      }
      if (item.id === 'artefacts' && this.artefacts.unread()) return { ...item, badge: { label: 'New artefacts' } };
      if (item.id === 'browser') {
        const selected = this.nav.taskId(), known = this.panelIntents.browserTasks();
        const state = this.taskBrowser()?.store.state();
        if (state && state.taskId === selected && state.scopeId === this.store.scopeId() && state.agentRequests?.length)
          return { ...item, badge: { count: state.agentRequests.length, tone: 'attention', label: 'Browser needs your input' } };
        const count = selected === null ? entries.filter(entry => entry.taskId !== null && known.has(entry.taskId)).length
          : Number(known.has(selected) || this.taskBrowser()?.tabs().some(tab => tab.url) === true);
        if (count) return { ...item, badge: { label: selected === null ? count + (count === 1 ? ' task with a preview' : ' tasks with previews') : 'Open browser tabs' } };
      }
      if (item.id === 'apps' && this.taskApps()?.hasActiveApp()) return { ...item, badge: { label: 'Active apps' } };
      if (item.id === 'terminal' && this.taskTerminal()?.store.snapshot()?.terminals.some(row => row.exitCode !== null && row.exitCode !== 0))
        return { ...item, badge: { tone: 'danger', label: 'A terminal exited with an error' } };
      return item;
    });
  });
  protected readonly panelConversation = computed(() => {
    const id = this.nav.taskId();
    return this.nav.entries().find(entry => entry.taskId === id)?.agentSessionId ??
      (Number(this.store.tasks().find(task => task.id === String(id))?.sessions.find(row => !row.local && row.kind !== 'native-agent')?.id) || null);
  });
  protected readonly paletteActions = computed<readonly PanelCommandAction[]>(() => [
    { id: 'overview', label: 'Overview', detail: 'Work across all projects', icon: 'grid', shortcut: this.mac ? '⌘ Shift O' : 'Ctrl Shift O' },
    ...(this.store.overviewOpen() && this.workNavigation.resumeLabel() ? [{ id: 'resume', label: 'Resume', detail: this.workNavigation.resumeLabel(), icon: 'back' }] : []),
    ...(this.history.back() ? [{ id: 'back', label: 'Go back', detail: 'Previous place', icon: 'back', shortcut: 'Alt ←' }] : []),
    ...(this.history.forward() ? [{ id: 'forward', label: 'Go forward', detail: 'Next place', icon: 'forward', shortcut: 'Alt →' }] : []),
    ...(this.nav.entries().some(entry => entry.stage === 'ready') ? [{ id: 'review', label: 'Start review', detail: this.nav.leadTitle(), icon: 'changes' }] : []),
    ...(this.panelConversation() && !this.nav.chatMatches() ? [{ id: 'chat', label: 'Open task conversation', detail: this.panelTask()?.name, icon: 'chat' }] : []),
    ...(this.nav.followAvailable() ? [{ id: 'follow', label: this.nav.following() ? 'Stop following lead updates' : 'Follow lead updates', detail: this.nav.leadTitle(), icon: 'lead' }] : []),
    ...(!this.shell()?.compact() ? [{ id: 'wide', label: this.nav.wide() ? 'Return to chat' : 'Expand side panel', icon: this.nav.wide() ? 'shrink' : 'expand' }] : []),
  ]);
  protected railTool(tool: PanelTool): void {
    if (this.nav.open() && this.panel() === tool) this.closePanel();
    else this.access.tool(tool);
  }
  protected openPlace(place: PanelPlace): void {
    this.palette.set(null);
    this.store.setOverview(false);
    this.access.visit(place, place.tool === 'changes' && this.nav.mainLead() !== null ? { comparison: 'branch' } : {});
  }
  protected paletteAction(id: string): void {
    this.palette.set(null);
    if (id === 'overview' || id === 'resume' || id === 'back' || id === 'forward') {
      // Wait until the modal has restored its opener before focusing the new surface.
      this.afterPalette = id;
      return;
    }
    this.store.setOverview(false);
    if (id === 'review') this.access.openIntent({ scopeId: this.store.scopeId()!, projectId: this.store.activeProject(),
      taskId: null, leadId: this.nav.mainLead() ?? undefined, tool: 'changes', startReview: true });
    else if (id === 'chat') void this.openPanelChat();
    else if (id === 'follow') this.nav.follow(!this.nav.following());
    else if (id === 'wide') { this.nav.setOpen(true); this.nav.setWide(!this.nav.wide()); }
  }
  protected paletteClosed(): void {
    const action = this.afterPalette;
    this.afterPalette = undefined;
    if (!action || !this.active() || this.palette() || this.store.dialogOpen()) return;
    if (action === 'overview') this.showOverview();
    else if (action === 'resume') this.resumeWork();
    else void this.history.go(action === 'back' ? -1 : 1);
  }
  protected toggleOverview(): void {
    if (this.store.overviewOpen()) this.resumeWork();
    else this.showOverview();
  }
  private showOverview(): void {
    if (!this.store.scopeId() || this.store.overviewOpen()) return;
    const active = this.root.ownerDocument.activeElement;
    this.returnFocus = active instanceof HTMLElement && this.conversation()?.nativeElement.contains(active) ? active : undefined;
    this.store.setOverview(true);
  }
  protected resumeWork(): void {
    if (!this.store.overviewOpen()) return;
    this.history.resume();
    const target = this.returnFocus;
    this.returnFocus = undefined;
    afterNextRender(() => {
      if (!this.conversationActive()) return;
      const region = this.conversation()?.nativeElement;
      if (!region || region.closest('[inert]')) return;
      if (target && region.contains(target) && !target.closest('[inert], [hidden]')) target.focus({ preventScroll: true });
      // The lead feed and decision queue restore their own editors once data arrives.
      else if (!this.leadsMain() && !region.contains(this.root.ownerDocument.activeElement)) region.focus({ preventScroll: true });
    }, { injector: this.injector });
  }
  protected async openWork(target: WorkspaceOverviewTarget): Promise<void> {
    const selection = await this.workNavigation.open(target);
    if (!selection || this.store.selected() !== selection || !this.conversationActive() || this.leadsMain()) return;
    if (this.nav.wide()) this.nav.setWide(false);
    if (this.shell()?.compact() && this.nav.open()) this.nav.setOpen(false);
    if (target.destination.kind === 'task' && target.destination.actionable)
      this.agentFocus.set({ selection, action: 'answer', from: selection.sessionId });
    else afterNextRender(() => {
      if (this.store.selected() === selection && this.conversationActive() && !this.leadsMain())
        this.conversation()?.nativeElement.focus({ preventScroll: true });
    }, { injector: this.injector });
  }
  protected async openPanelChat(): Promise<void> {
    const target = this.codeTarget();
    if (!target || this.store.offline()) return;
    const sessionId = this.panelConversation();
    if (!sessionId) return;
    const context = this.nav.contextKey();
    const opened = await this.store.openSession(target.scopeId, { taskId: target.taskId, sessionId, projectId: this.panelTask()?.projectId });
    if (!opened || opened !== this.store.selected()) return;
    if (context === this.nav.contextKey()) this.leads.closeMain();
    if (!this.leadsMain() && this.shell()?.compact()) this.closePanel();
  }
  protected openResource(intent: LeadToolOpen): void {
    if (!this.access.openResource(intent)) return;
    if (intent.port && intent.terminalId) this.pendingPort.set({ scopeId: intent.scopeId, taskId: intent.taskId, terminalId: intent.terminalId, port: intent.port });
  }
  protected onAppsIdle(): void {
    if (this.panel() !== 'apps' || this.nav.mainLead() !== null) return;
    const hadFocus = this.root.querySelector('ex-task-apps')?.contains(document.activeElement);
    this.access.tool('changes');
    this.store.appLink.set(null);
    if (hadFocus) afterNextRender(() => this.root.querySelector<HTMLElement>('[data-panel-tool="changes"]')?.focus(), { injector: this.injector });
  }
  readonly agentFocus = signal<AgentChatFocus | null>(null);
  readonly agentNavigationBusy = signal(false);
  readonly agentNavigationError = signal('');
  private readonly returnOrigins = new Map<number, { readonly parent: number; readonly itemId?: string }>();
  private agentScope: string | null = null;
  readonly codeFile = signal<CodeFileIntent | null>(null);
  protected readonly presentedFile = computed<CodeFileIntent | null>(() => {
    const target = this.codeTarget(), path = this.access.detail().path;
    return target && path && this.panel() === 'code' ? { ...target, file: { path, fromChanges: true } } : this.codeFile();
  });
  readonly reviewTarget = signal<ChatReviewTarget | CodeTarget | null>(null);
  readonly selectedReview = computed(() => {
    const target = this.reviewTarget(), selected = this.panelSession();
    const task = this.codeTarget();
    if (!this.access.detail().comparison && target && 'turnId' in target && selected && target.scopeId === selected.scopeId &&
        target.taskId === selected.taskId && target.sessionId === selected.sessionId) return target;
    if (!this.store.taskReviewAvailable() || !task || this.panelTask()?.state !== 'ready') return null;
    return target && !('turnId' in target) && target.taskId === task.taskId && target.scopeId === task.scopeId ? target : task;
  });
  openCode(review: CodeTarget, path: string): void {
    const target = this.codeTarget();
    if (!target || this.selectedReview() !== review || !this.nav.open() || this.panel() !== 'changes' ||
        this.store.offline() || review.scopeId !== target.scopeId || review.taskId !== target.taskId) return;
    this.codeFile.set({ ...target, file: { path, fromChanges: true } });
    this.access.tool('code');
    this.nav.setWide(true);
  }
  openChatFile(intent: CodeTarget & { readonly sessionId: number; readonly path: string }): void {
    const selected = this.store.selected();
    if (!selected || this.leadsMain() || this.store.offline() || selected.scopeId !== intent.scopeId ||
        selected.taskId !== intent.taskId || selected.sessionId !== intent.sessionId) return;
    this.access.visit({ taskId: intent.taskId, tool: 'code' });
    this.codeFile.set({ scopeId: intent.scopeId, taskId: intent.taskId, file: { path: intent.path, fromChat: true } });
  }
  reviewWorkingTree(): void {
    const target = this.store.taskSelection();
    if (!target) return;
    this.reviewTarget.set({ ...target });
    this.access.visit({ taskId: target.taskId, tool: 'changes' });
  }
  review(target: ChatReviewTarget): void {
    const selected = this.store.selected();
    if (this.leadsMain() || selected?.scopeId !== target.scopeId || selected.taskId !== target.taskId || selected.sessionId !== target.sessionId) return;
    this.reviewTarget.set(target); this.access.visit({ taskId: target.taskId, tool: 'changes' });
  }
  readonly terminalSelection = computed(() => this.readyTargetId() !== null ? this.codeTarget() : null);
  private readonly chatDrafts = inject(SessionChatDrafts);
  private composerFocusFrame?: number;
  private readonly terminalBridge = inject(ELEVENEX_BRIDGE);
  readonly terminalBrowser = linkedSignal<CodeTarget | null, TerminalBrowserIntent | null>({ source: this.codeTarget, computation: () => null });
  private readonly pendingPort = linkedSignal<string, TerminalBrowserIntent | null>({
    source: () => JSON.stringify([this.store.scopeId(), this.nav.contextKey(), this.nav.taskId(), this.panel(), this.nav.open(), this.access.detail().port]), computation: () => null,
  });
  readonly selectedTerminalBrowser = computed(() => { const intent = this.terminalBrowser(), selected = this.codeTarget(); return intent && selected?.scopeId === intent.scopeId && selected.taskId === intent.taskId ? intent : null; });
  readonly terminalBrowserError = signal('');
  readonly terminalBrowserUrl = signal('');
  readonly terminalBrowserBusy = signal(false);
  readonly terminalCopyBusy = signal(false);
  readonly terminalCopied = signal(false);
  private terminalCopyTimer?: ReturnType<typeof setTimeout>;
  readonly terminalBrowserState = computed<TerminalBrowserState | null>(() => {
    const intent = this.selectedTerminalBrowser();
    return intent ? { terminalId: intent.terminalId, port: intent.port, busy: this.terminalBrowserBusy(), error: this.terminalBrowserError(), url: this.terminalBrowserUrl(),
      ...(this.terminalCopyBusy() ? { copyBusy: true } : {}), ...(this.terminalCopied() ? { copied: true } : {}) } : null;
  });
  private terminalBrowserOpening?: TerminalBrowserIntent;
  askTerminal(question: TerminalQuestion): void {
    const selected = this.panelSession();
    if (!selected || selected.scopeId !== question.scopeId || selected.taskId !== question.taskId || this.store.offline()) return;
    const entry = this.chatDrafts.entry(selected);
    const context = `Help me understand this terminal failure.\n\nCommand: ${question.command.slice(0, 4096)}\nExit code: ${question.code}\n\nTerminal output (last 80 lines, bounded):\n${question.output.slice(-8000)}`;
    const text = entry.text();
    entry.setText((text ? text + '\n\n' : '') + context);
    if (this.shell()?.compact()) this.closePanel(); else this.nav.setWide(false);
    if (this.composerFocusFrame !== undefined) cancelAnimationFrame(this.composerFocusFrame);
    this.composerFocusFrame = requestAnimationFrame(() => {
      this.composerFocusFrame = undefined;
      const current = this.store.selected();
      if (current?.scopeId === selected.scopeId && current.taskId === selected.taskId && current.sessionId === selected.sessionId) this.focusWriting();
    });
  }
  openTerminalPort(intent: TerminalBrowserIntent, copy = false): void {
    const selected = this.codeTarget();
    if (!selected || selected.scopeId !== intent.scopeId || selected.taskId !== intent.taskId) return;
    const opening = this.terminalBrowserOpening;
    if (opening?.scopeId === intent.scopeId && opening.taskId === intent.taskId && opening.terminalId === intent.terminalId && opening.port === intent.port) return;
    const previous = this.selectedTerminalBrowser();
    if (previous?.terminalId !== intent.terminalId || previous.port !== intent.port) this.terminalBrowserUrl.set('');
    this.terminalBrowser.set(intent);
    void this.launchTerminalPort(copy);
  }
  async launchTerminalPort(copy = false): Promise<void> {
    const intent = this.selectedTerminalBrowser();
    if (!intent || this.terminalBrowserOpening === intent || this.store.offline()) return;
    this.terminalBrowserOpening = intent;
    clearTimeout(this.terminalCopyTimer);
    this.terminalCopied.set(false);
    this.terminalBrowserBusy.set(!copy); this.terminalCopyBusy.set(copy); this.terminalBrowserError.set('');
    const current = () => this.terminalBrowserOpening === intent && this.selectedTerminalBrowser() === intent;
    try {
      const target = { taskId: intent.taskId, terminalId: intent.terminalId, port: intent.port };
      const reply = copy
        ? await this.terminalBridge.taskTerminalCopyPort(intent.scopeId, target)
        : await this.terminalBridge.taskTerminalOpenPort(intent.scopeId, target);
      if (!current()) return;
      if (!reply.ok) this.terminalBrowserError.set(reply.error.message);
      else {
        this.terminalBrowserUrl.set(reply.value.url ?? '');
        if (copy && reply.value.url) {
          this.terminalCopied.set(true);
          this.terminalCopyTimer = setTimeout(() => this.terminalCopied.set(false), 2000);
        }
      }
    } catch {
      if (current()) this.terminalBrowserError.set(copy ? 'Could not copy the URL. Check the connection and try again.' : 'Could not open this service. Check the terminal and connection.');
    } finally {
      if (this.terminalBrowserOpening === intent) {
        this.terminalBrowserOpening = undefined;
        this.terminalBrowserBusy.set(false);
        this.terminalCopyBusy.set(false);
      }
    }
  }
  readonly launch = signal<'idle' | 'creating' | 'flying'>('idle');
  private readonly setupStarted = signal(false);
  readonly onboarding = computed(() => this.launch() !== 'idle' || (!!this.store.scopeId() && !this.store.loading() && !this.store.projects().length && (!this.store.error() || this.setupStarted())));
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private source: CreateProjectIntent | null = null;
  private flights: Animation[] = [];
  private disposers: (() => void)[] = [];
  private launchRevision = 0;
  private readonly preparationMachineId = computed(() => this.machine().id);

  constructor() {
    this.store.bindLeadResume(this.workNavigation);
    afterRenderEffect({ read: () => {
      const shell = this.shell(), width = shell?.settledPanelWidth();
      const split = shell?.panelWide() && !shell.compact() && this.splitPlan() && this.nav.mainLead() !== null && this.panel() !== 'tasks';
      const inset = split && width ? Math.min(width * .3, 320) : this.stripElement()?.nativeElement.offsetWidth ?? 0;
      this.reviewWidth.set(width === undefined ? undefined : Math.max(0, width - inset));
    } });
    effect(() => {
      const port = this.pendingPort(), target = this.codeTarget();
      if (port && target?.taskId === port.taskId && target.scopeId === port.scopeId && this.active() && !this.store.offline()) {
        this.pendingPort.set(null);
        untracked(() => this.openTerminalPort(port));
      }
    });
    this.panelIntents.requests.pipe(takeUntilDestroyed()).subscribe(intent => {
      if (this.active() && (!intent.followOnly || this.mayFollow())) this.access.openIntent(intent);
    });
    this.access.observeLeadUpdates(this.conversationActive, () => this.mayFollow());
    const stopReveal = this.terminalBridge.onTaskBrowserRevealTask?.(target => {
      if (!this.conversationActive() || target.scopeId !== this.store.scopeId() || this.store.offline()) return;
      if (this.store.activeProject() === 'all' || this.leadsMain() || this.nav.pinned() || this.nav.targets().some(row => row.id === target.taskId))
        this.access.visit({ taskId: target.taskId, tool: 'browser' });
      else void this.store.revealBrowserTask(target.taskId);
    });
    inject(DestroyRef).onDestroy(() => stopReveal?.());
    effect(() => {
      this.store.scopeId(); this.store.activeProject(); this.active();
      this.afterPalette = undefined;
      untracked(() => this.palette.set(null));
    });
    effect(() => {
      const scope = this.store.scopeId(), selection = this.store.selected();
      if (scope !== this.agentScope) {
        this.agentScope = scope;
        this.returnOrigins.clear();
      }
      untracked(() => {
        if (this.agentFocus()?.selection !== selection) this.agentFocus.set(null);
        this.agentNavigationError.set('');
      });
    });
    effect(() => {
      const file = this.codeFile(), target = this.codeTarget();
      if (file && (file.scopeId !== target?.scopeId || file.taskId !== target.taskId)) this.codeFile.set(null);
    });
    effect(() => {
      const selected = this.store.selected(), target = this.reviewTarget();
      if (selected && target && 'turnId' in target && selected.taskId === target.taskId && selected.sessionId === target.sessionId && selected.scopeId !== target.scopeId && !this.store.offline() && !this.store.restoring()) this.reviewTarget.set({ ...target, scopeId: selected.scopeId });
    });
    effect(() => this.store.connect(this.machine(), this.active() || this.preparing(), this.active()));
    // WorkStart unmounts on success: focus the new lead's chat, or the new
    // session's composer, never <body> (plan §4.12). Setup can take a few frames.
    let startFocus: number | undefined;
    effect(onCleanup => {
      const started = this.workStart.started();
      if (!started) return;
      let frames = 30;
      const focus = () => {
        startFocus = undefined;
        if (!this.active()) return;
        const main = this.root.querySelector<HTMLElement>('.main-content');
        const target = main?.querySelector<HTMLElement>(started.mode === 'lead' ? 'ex-lead-view ex-composer textarea, ex-lead-view [data-lead-focus]' : 'ex-session-chat ex-composer textarea');
        if (target) { target.focus({ preventScroll: true }); return; }
        if (frames-- > 0) startFocus = requestAnimationFrame(focus);
        else this.root.querySelector<HTMLElement>('ex-workspace-navigation header ex-icon-button button')?.focus({ preventScroll: true });
      };
      startFocus = requestAnimationFrame(focus);
      onCleanup(() => { if (startFocus !== undefined) cancelAnimationFrame(startFocus); });
    });
    effect(() => {
      const target = this.store.taskArtefactsAvailable() && !this.store.offline() ? this.codeTarget() : null;
      const visible = this.active() && this.panel() === 'artefacts' && (this.nav.open() || this.shell()?.panelPresent() === true);
      const address = this.access.detail().artefact;
      untracked(() => {
        this.artefacts.connect(target, visible);
        if (visible && target && address?.taskId === target.taskId && this.artefacts.selected() !== address) this.artefacts.select(address);
      });
    });
    effect(() => {
      this.artefacts.document();
      this.artefactNotice.set('');
      this.copiedArtefactCode.set(null);
      clearTimeout(this.artefactCopyTimer);
    });
    let creationOrigin: string | null = null;
    afterRenderEffect(() => {
      const key = this.store.selectedCreationKey();
      if (key === creationOrigin) return;
      creationOrigin = key;
      if (!key || !this.active()) return;
      // New-session navigation must expose the composer when a side view covers it.
      const compact = this.shell()?.compact() === true;
      if (!this.wideReview() && !(compact && this.panelOpen())) return;
      this.wideReview.set(false);
      if (compact) this.panelOpen.set(false);
      if (this.composerFocusFrame !== undefined) cancelAnimationFrame(this.composerFocusFrame);
      this.composerFocusFrame = requestAnimationFrame(() => {
        this.composerFocusFrame = undefined;
        if (this.active() && this.store.selectedCreationKey() === key) this.focusWriting();
      });
    });
    afterRenderEffect(onCleanup => {
      const machineId = this.preparationMachineId(), generation = this.generation();
      // Let first-use templates/styles/layout paint before starting the launch.
      // Two frames cross a paint boundary; no backend response gates opening.
      let frame: number | undefined = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          this.prepared.emit({ machineId, generation });
        });
      });
      onCleanup(() => { if (frame !== undefined) cancelAnimationFrame(frame); });
    });
    effect(() => { if (!this.active()) this.stopLaunch(); });
    effect(() => { if (!this.store.scopeId()) this.stopLaunch(); });
    afterRenderEffect(() => {
      if (this.launch() !== 'creating' || this.store.busy()) return;
      if (this.store.projects().length) this.flyHome();
      else if (this.store.error()) { this.source = null; this.launch.set('idle'); }
    });
    afterRenderEffect(() => {
      const projectId = this.store.projectCreated();
      if (!projectId || this.onboarding() || this.store.dialogOpen() || this.store.loading() || this.store.activeProject() !== String(projectId)) return;
      const action = this.root.querySelector<HTMLButtonElement>('[data-new-task]');
      if (!action || action.disabled) return;
      action.focus({ preventScroll: true });
      this.store.projectCreated.set(null);
    });
    inject(DestroyRef).onDestroy(() => {
      this.terminalBrowserOpening = undefined;
      clearTimeout(this.terminalCopyTimer);
      clearTimeout(this.artefactCopyTimer);
      this.stopLaunch();
      if (this.composerFocusFrame !== undefined) cancelAnimationFrame(this.composerFocusFrame);
    });
  }

  projectSubmitted(intent: CreateProjectIntent): void { this.setupStarted.set(true); this.source = intent; this.launch.set('creating'); }

  private flyHome(): void {
    const intent = this.source;
    this.launch.set('flying');
    const revision = ++this.launchRevision;
    const from = intent?.card.querySelector<HTMLElement>('[data-np="face"] ex-project-mark');
    const to = this.root.querySelector<HTMLElement>('[data-project-id] ex-project-mark');
    const finish = () => { if (revision === this.launchRevision) { this.launch.set('idle'); this.source = null; this.setupStarted.set(false); } };
    if (!intent || !from || !to) { finish(); return; }
    // Keep flight copies outside the modal's receding/blurred background. This
    // owner still cancels every copy when its workspace or scope goes away.
    const flightRoot = this.root.ownerDocument.body;
    const flight = jumpHome(flightRoot, from, to, { landed: element => {
      if (revision === this.launchRevision) this.disposers.push(settleMark(flightRoot, element, intent.project.hue));
    } });
    const name = intent.card.querySelector<HTMLElement>('[data-np="name"]');
    const heading = this.root.querySelector<HTMLElement>('ex-workspace-navigation h1');
    if (name && heading) {
      const nameFlight = jumpHome(flightRoot, name, heading, { text: intent.project.name, grow: .06, shadow: false, dur: 940, delay: 50, peak: 62, scale: heading.offsetHeight / Math.max(1, name.offsetHeight) });
      if (nameFlight) this.flights.push(nameFlight);
    }
    if (flight) { this.flights.push(flight); void flight.finished.then(finish, finish); }
    else finish();
  }

  private stopLaunch(): void {
    this.launchRevision++;
    for (const flight of this.flights) flight.cancel();
    for (const dispose of this.disposers) dispose();
    this.flights = []; this.disposers = []; this.source = null; this.launch.set('idle'); this.setupStarted.set(false);
  }

  private readonly taskBrowser = viewChild(TaskBrowserComponent);
  pickBrowserElement(request: { scopeId: string; taskId: number; sessionId: number; tabId?: string }): void {
    const selected = this.store.selected();
    if (!selected || selected.scopeId !== request.scopeId || selected.taskId !== request.taskId || selected.sessionId !== request.sessionId) return;
    this.access.visit({ taskId: request.taskId, tool: 'browser' });
    afterNextRender(() => {
      if (this.panelSession() === selected && this.panel() === 'browser' && this.nav.open()) void this.taskBrowser()?.beginElementPick(request.tabId);
    }, { injector: this.injector });
  }
  private readonly chat = viewChild(SessionChatComponent);
  protected readonly canMentionArtefact = computed(() => this.nav.chatMatches() && this.chat()?.canStageArtefact() === true);

  openChatArtefact(intent: ChatSelection & { readonly address: TaskArtefactAddress }): void {
    const selected = this.store.selected();
    if (!this.store.taskArtefactsAvailable() || !this.active() || this.store.offline() ||
        selected?.scopeId !== intent.scopeId || selected.taskId !== intent.taskId || selected.sessionId !== intent.sessionId ||
        intent.address.taskId !== selected.taskId) return;
    this.access.visit({ taskId: intent.taskId, tool: 'artefacts' });
    this.artefacts.connect(selected, true);
    this.artefacts.select(intent.address);
  }

  mentionArtefact(reference: { readonly part?: string; readonly quote?: string; readonly page?: string }): void {
    const text = this.artefactReference(reference);
    if (!text || !this.canMentionArtefact()) return;
    if (!this.chat()?.stageArtefactReference(text)) {
      this.artefactNotice.set('The draft is too long to add this reference.');
      return;
    }
    if (this.shell()?.compact()) this.closePanel();
    this.wideReview.set(false);
    const selected = this.store.selected();
    if (this.composerFocusFrame !== undefined) cancelAnimationFrame(this.composerFocusFrame);
    this.composerFocusFrame = requestAnimationFrame(() => {
      this.composerFocusFrame = undefined;
      if (this.active() && this.store.selected() === selected) this.focusWriting();
    });
  }

  copyArtefactReference(reference: { readonly part?: string; readonly quote?: string; readonly page?: string }): void {
    const text = this.artefactReference(reference);
    if (text) void this.copyArtefactText(text, false);
  }

  protected async copyArtefactText(text: string, code: boolean): Promise<void> {
    const document = this.artefacts.document();
    if (!document) return;
    try {
      await this.terminalBridge.writeClipboardText(text);
      if (this.artefacts.document() !== document) return;
      clearTimeout(this.artefactCopyTimer);
      this.artefactNotice.set(code ? 'Code copied' : 'Reference copied');
      if (code) this.copiedArtefactCode.set(text);
      this.artefactCopyTimer = setTimeout(() => { this.artefactNotice.set(''); this.copiedArtefactCode.set(null); }, 2000);
    } catch {
      if (this.artefacts.document() === document) this.artefactNotice.set('Could not write to the clipboard.');
    }
  }

  private artefactReference({ part, quote, page }: { readonly part?: string; readonly quote?: string; readonly page?: string }): string | null {
    const document = this.artefacts.document(), target = this.codeTarget();
    if (!document || document.artefact.taskId !== target?.taskId || this.store.offline() ||
        !this.nav.open() || this.panel() !== 'artefacts') return null;
    const artefact = document.artefact;
    const anchor = isTaskArtefactPart(part) ? part : undefined;
    const label = anchor ? artefactPartLabel(document, anchor) ?? anchor : undefined;
    const promptText = (value: string) => value.replace(/[❶-❽]/gu, marker => String(marker.charCodeAt(0) - 0x2775));
    const title = promptText(label ? `${artefact.title} — ${label}` : artefact.title);
    const excerpt = quote && Array.from(quote.slice(0, 320), character =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? ' ' : character).join('').replace(/\s+/g, ' ').trim();
    const link = taskArtefactMarkdownLink({ ...artefact, part: anchor, page: isTaskArtefactFilePath(page) ? page : undefined }, title);
    return excerpt ? `${link}\n> ${promptText(excerpt)}` : link;
  }

  async openAgentSession(event: { readonly source: ChatSelection; readonly intent: AgentWorkIntent & {
    readonly target: { readonly kind: 'session'; readonly session: SessionAgentReference };
  } }): Promise<void> {
    const { source, intent } = event;
    const session = intent.target.session;
    const anchor = intent.origin?.closest<HTMLElement>('[data-work-step]')?.dataset['workStep'];
    if (this.store.selected() !== source || this.agentNavigationBusy()) return;
    this.agentNavigationBusy.set(true);
    this.agentNavigationError.set('');
    const previousError = this.store.error();
    try {
      const selected = await this.store.openLinkedSession(source, session);
      if (!selected) {
        if (this.store.selected() === source) {
          this.agentNavigationError.set(this.store.error() !== previousError ? this.store.error() || 'Could not open this session.' : 'Could not open this session.');
        }
        return;
      }
      if (selected !== this.store.selected() || !this.active()) return;
      const prior = this.returnOrigins.get(source.sessionId);
      if (selected !== source && intent.action !== 'return') {
        this.returnOrigins.delete(selected.sessionId);
        this.returnOrigins.set(selected.sessionId, { parent: source.sessionId, itemId: anchor });
        if (this.returnOrigins.size > 32) {
          const oldest = this.returnOrigins.keys().next().value;
          if (oldest !== undefined) this.returnOrigins.delete(oldest);
        }
      }
      this.wideReview.set(false);
      if (this.shell()?.compact() && this.nav.open()) this.closePanel();
      this.agentFocus.set({
        selection: selected, action: intent.action, from: source.sessionId,
        itemId: intent.itemId ?? (intent.action === 'return' && prior?.parent === selected.sessionId ? prior.itemId : undefined),
      });
    } finally {
      this.agentNavigationBusy.set(false);
    }
  }
  browserAttention(): void {
    const taskId = this.readyTargetId();
    if (!this.active() || this.palette() || taskId === null || this.store.dialogOpen() || this.nav.pinned()) return;
    if (this.nav.chatMatches()) this.access.tool('browser');
    else if (this.mayFollow()) this.access.visit({ taskId, tool: 'browser' }, {}, true);
  }
  browserContext(intent: BrowserComposerIntent): void {
    const selected = this.panelSession();
    if (!selected || selected.scopeId !== intent.scopeId || selected.taskId !== intent.taskId || selected.sessionId !== intent.sessionId) return;
    const staged = this.chat()?.stageBrowserContext(intent.text, intent.element) ?? null;
    this.taskBrowser()?.contextStaged(intent, staged);
  }

  discardSessionDraft(): void {
    const starting = this.store.selectedCreation();
    if (!starting || starting.status === 'creating') return;
    this.store.discardSessionCreation();
    const selected = this.store.selected();
    if (this.composerFocusFrame !== undefined) cancelAnimationFrame(this.composerFocusFrame);
    this.composerFocusFrame = requestAnimationFrame(() => {
      this.composerFocusFrame = undefined;
      if (!this.active() || this.store.selected() !== selected || this.store.selectedCreation()) return;
      if (selected) this.focusWriting();
      else this.root.querySelector<HTMLButtonElement>(`[data-task-id="${starting.taskId}"] header .add button`)?.focus({ preventScroll: true });
    });
  }
  backFromNativeAgent(): void {
    const parent = this.store.selected();
    this.store.closeNativeAgent();
    afterNextRender(() => {
      if (parent && this.store.selected() === parent)
        this.root.querySelector<HTMLButtonElement>(`[data-session-id="${parent.sessionId}"] > button.select`)?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }
  focusWriting(): void {
    if (!this.store.selectedNativeAgent()) this.root.querySelector<HTMLTextAreaElement>('ex-composer textarea')?.focus({ preventScroll: true });
  }
  private mayFollow(): boolean {
    return this.conversationActive() && this.nav.following() && !this.nav.pinned() && !this.nav.wide() && !this.palette() && !this.store.dialogOpen() &&
      !document.hidden && document.hasFocus() && !document.querySelector('.cdk-overlay-container :is([role="dialog"], [role="menu"])') &&
      !document.activeElement?.closest('ex-code-panel, ex-task-terminal, ex-diff-review, ex-review-approval, ex-lead-review-walk');
  }
  closePanel(): void { this.codeFile.set(null); this.nav.follow(false); this.nav.setOpen(false); }
  togglePanel(): void {
    if (this.store.overviewOpen()) { this.store.setOverview(false); this.nav.setOpen(true); }
    else if (this.nav.open()) this.closePanel();
    else this.nav.setOpen(true);
  }

  /** A decision's source link opens the agent session at the turn that asked. */
  async openLeadSource(target: SourceTarget): Promise<void> {
    const scope = this.leads.scopeId(), view = this.leads.viewing();
    if (!scope || view?.kind !== 'lead' || this.store.offline()) return;
    const opened = await this.store.openSession(scope, {
      taskId: Number(target.taskId), sessionId: Number(target.sessionId), projectId: this.leads.selectedLead()?.projectId,
    });
    if (opened && this.store.selected() === opened && this.leads.viewing() === view && this.leads.scopeId() === scope)
      this.leads.closeMain();
  }
  setStartMode(mode: 'task' | 'lead'): void { this.leads.open('start', { mode }); }

  shortcut(event: KeyboardEvent): void {
    if (!this.active() || this.root.closest('[hidden]') || event.defaultPrevented || event.isComposing ||
      this.palette() || this.store.dialogOpen() || this.onboarding() ||
      document.querySelector('.cdk-overlay-container :is([role="dialog"], [role="menu"]), ex-commit-panel [role="dialog"]')) return;
    const key = event.key.toLowerCase();
    const modifier = event.metaKey || event.ctrlKey;
    if (event.getModifierState('AltGraph')) return;
    if (modifier && event.shiftKey && !event.altKey && key === 'o' && this.store.scopeId()) {
      event.preventDefault();
      if (!event.repeat) this.toggleOverview();
      return;
    }
    if (modifier && !event.altKey && !event.shiftKey && (key === 'k' || key === 'tab' || key === '\\')) {
      event.preventDefault();
      if (key === '\\') this.togglePanel(); else this.palette.set(key === 'tab' ? 'recent' : 'all');
      return;
    }
    if (event.altKey && !modifier && !event.shiftKey) {
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"]')) return;
      const digit = /^Digit([1-7])$/.exec(event.code)?.[1] ?? (/^[1-7]$/.test(key) ? key : null);
      if ((key === 'arrowleft' && this.history.back()) || (key === 'arrowright' && this.history.forward())) {
        event.preventDefault(); void this.history.go(key === 'arrowleft' ? -1 : 1);
      } else if (digit) {
        const tool = this.toolPreferences.arrange(this.tools())[Number(digit) - 1];
        if (tool) { event.preventDefault(); this.store.setOverview(false); this.access.tool(tool.id); }
      } else if (key === 'arrowup' || key === 'arrowdown') {
        const targets = this.pickerTargets();
        if (targets.length < 2) return;
        event.preventDefault();
        const index = targets.findIndex(row => row.id === this.nav.taskId());
        this.access.selectTarget(targets[(index + (key === 'arrowdown' ? 1 : -1) + targets.length) % targets.length]!.id);
      }
      return;
    }
    if (!modifier) return;
    if ((key === 'n' || event.code === 'KeyN') && event.altKey && !event.shiftKey && this.store.selectedTask() && !this.store.busy() && this.store.selectedTask()?.state === 'ready') {
      event.preventDefault(); void this.store.createSession(String(this.store.selectedTask()!.id));
    } else if ((key === 'l' || key === 'n') && !event.shiftKey && !event.altKey && this.leads.scopeId() && this.store.projects().length) {
      // With Leads on, one New opens WorkStart: ⌘N in Task mode, ⌘L in Lead mode (plan §4.10).
      event.preventDefault(); this.leads.open('start', { mode: key === 'l' ? 'lead' : 'task' });
    } else if (key === 'i' && !event.shiftKey && !event.altKey && this.leads.scopeId()) {
      event.preventDefault(); this.leads.open('queue');
    } else if (key === 'n' && !event.shiftKey && !event.altKey && this.store.projects().length) {
      event.preventDefault(); void this.store.openNewTask();
    } else if (event.shiftKey && key === 'r' && (this.nav.mainLead() !== null || this.nav.taskId() !== null)) {
      event.preventDefault(); this.store.setOverview(false); this.access.tool('changes'); this.nav.setWide(!this.nav.wide());
    } else if (/^[0-9]$/.test(key) && !event.shiftKey && !event.altKey && !this.store.busy()) {
      const projectId = key === '0' ? 'all' : this.store.projects()[Number(key) - 1]?.id;
      if (projectId) { event.preventDefault(); this.history.selectProject(projectId); }
    }
  }
}
