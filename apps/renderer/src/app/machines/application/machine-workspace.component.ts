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
import { AppShellComponent } from '../../shell/app-shell.component';
import { AutoHeightDirective, ButtonComponent, FoldComponent, IconComponent, SkeletonComponent, StatusGlyphComponent } from '../../ui';
import { WorkspacePanelsComponent } from '../../workbench/workspace-panels.component';
import { PANEL_TOOLS, PanelToolPreferences, PanelToolRailComponent, PanelCommandPaletteComponent,
  type PanelCommandAction, type PanelPlace, type PanelTool, type PanelToolItem } from '../../workbench/panel-navigation';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { WorkspacePanelNavigation } from '../../workspace/workspace-panel-navigation';
import { WorkspaceToolAccess } from '../../workspace/workspace-tool-access';
import { WorkspacePanelHistory } from '../../workspace/workspace-panel-history';
import { workspaceTaskStage } from '../../workspace/workspace.models';
import { ReviewViewedFiles } from '../../task-review/review-viewed-files';
import { WorkspaceDialogsComponent, WorkspaceNavigationComponent, WorkspaceProjectRailComponent, WorkspaceStore, WorkspaceTaskSetupComponent, WorkspaceTaskHeaderComponent, workspaceTaskSignal } from '../../workspace';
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

import { LeadDockComponent } from '../../leads/lead-dock.component';
import { LeadProgressComponent } from '../../leads/lead-progress.component';
import { LeadStore } from '../../leads/lead.store';
import { LeadTravel } from '../../leads/lead-travel';
import { LeadPlaceComponent } from '../../leads/lead-place.component';
import { DeskComponent } from '../../leads/desk.component';
import { StartChatComponent, StartHandover, StartStore } from '../../start';

/** Connected workspace lifetime. The machine owner retains chrome and transport recovery. */
@Component({
  selector: 'ex-machine-workspace',
  providers: [WorkspaceStore, LeadTravel, LeadStore, ArtefactStore, SessionChatDrafts, SessionChatClient, SessionChatOutbox, WorkspaceWritingJournal, PanelToolIntents, WorkspacePanelNavigation, WorkspaceToolAccess, WorkspacePanelHistory, ReviewViewedFiles, StartStore],
  imports: [LeadPlaceComponent, LeadDockComponent, LeadProgressComponent, StartChatComponent, DeskComponent, TaskAppsComponent, ArtefactsComponent, CodePanelComponent, TaskBrowserComponent, TaskTerminalComponent, OpensWhenBackComponent, SessionChatReviewComponent, SessionChatComponent, AppShellComponent, AutoHeightDirective, ButtonComponent, FoldComponent, IconComponent, SkeletonComponent, StatusGlyphComponent, WorkspacePanelsComponent, WorkspaceProjectRailComponent, WorkspaceNavigationComponent, WorkspaceTaskHeaderComponent, WorkspaceDialogsComponent, WorkspaceTaskSetupComponent, PanelToolRailComponent, PanelCommandPaletteComponent],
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
  readonly leads = inject(LeadStore);
  readonly start = inject(StartStore);
  /** A conversation was open here last time and comes back. */
  readonly returning = input(false);
  protected readonly chatPresets = computed(() => this.chat()?.store.state()?.presets ?? []);
  protected readonly destination = computed(() => {
    const worker = this.leads.worker();
    return this.leads.lead() || this.leads.begins() ? 'the lead' : worker ? 'the agent on ' + worker.name : '';
  });
  /** Mounted on first use, and kept while its fold closes. */
  protected readonly branchBar = linkedSignal<{ task: number | undefined; open: boolean }, boolean>({
    source: () => ({ task: this.leads.current()?.task, open: this.leads.showBranch() }),
    computation: (now, before) => now.open || before?.source.task === now.task && !!before?.value,
  });
  protected readonly access = inject(WorkspaceToolAccess);
  private readonly history = inject(WorkspacePanelHistory);
  private readonly toolPreferences = inject(PanelToolPreferences);
  protected readonly nav = this.access.nav;
  private readonly panelIntents = inject(PanelToolIntents);
  readonly panel = this.nav.tool;
  readonly panelTask = this.nav.task;
  readonly codeTarget = this.access.target;
  protected readonly panelSession = this.access.chat;
  protected readonly readyTargetId = computed(() => this.panelTask()?.state === 'ready' ? this.panelTask()?.id ?? null : null);
  protected readonly overview = computed(() => !this.panelTask());
  protected readonly palette = signal<'all' | 'recent' | null>(null);
  /** Lifecycle of the open session's workspace while it isn't simply ready. */
  protected readonly workspaceNotice = computed(() => { const task = this.store.selectedTask(); return task ? workspaceTaskSignal(task) : null; });
  /** The first message of the open conversation, until its transcript has it. */
  protected readonly firstMessage = computed(() => this.start.messageOf(this.store.selectedTask(), this.store.selected()?.sessionId));
  /** Somebody wrote before the machine was there. What it brings back does not take the field away. */
  private readonly kept = signal(false);
  /** Where somebody lands who has nothing here yet. Once for each machine, so that leaving it leads to the Desk. */
  private readonly offered = linkedSignal({ source: () => this.machine().id, computation: () => false });
  /** A Desk without goals has nothing to show. What was closed can still be undone there. */
  private readonly goalless = computed(() => this.leads.known() && !this.leads.error() && !this.leads.cards().length && !this.leads.beginning().length && !this.leads.requests().length &&
    !this.leads.closed().length && !this.leads.more());
  readonly starting = computed(() => {
    if (this.leads.creating() || this.kept()) return true;
    const fresh = !this.returning() && !this.start.hadGoals(), elsewhere = this.store.chatOpen() || !!this.store.pendingTask() || this.store.closed();
    if (this.store.opening()) return this.start.written() || fresh && !elsewhere;
    if (elsewhere) return false;
    if (!this.store.projects().length) return !this.returning() || !this.store.loading();
    return !this.offered() && (this.leads.known() ? this.goalless() : fresh);
  });
  /** The conversation is open behind the start view, which still shows its message. */
  protected readonly handing = computed(() => {
    const receipt = this.start.receipt();
    return !!receipt && !this.start.message()?.error && this.store.selected()?.sessionId === receipt.session;
  });
  /** Tools belong to a task. Coming with the first one, they would push aside what is being read, so they wait for
   * its conversation. Once there, they stay. */
  protected readonly toolsShown = linkedSignal<{ readonly ready: boolean; readonly start: boolean }, boolean>({
    source: () => ({ ready: !!this.store.scopeId() && this.store.projects().length > 0, start: this.starting() || this.handing() }),
    computation: (now, before) => now.ready && (!now.start || !!before?.value),
  });
  private readonly startView = viewChild(StartChatComponent);
  private readonly startMotion = new StartHandover();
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
  protected readonly terminalVisible = computed(() => this.active() && this.nav.open() && this.panel() === 'terminal');
  readonly wideReview = this.store.wideReview;
  protected readonly artefacts = inject(ArtefactStore);
  private readonly shell = viewChild(AppShellComponent);
  protected readonly reviewWidth = computed(() => this.shell()?.settledPanelWidth());
  protected readonly artefactNotice = signal('');
  protected readonly copiedArtefactCode = signal<string | null>(null);
  private artefactCopyTimer?: ReturnType<typeof setTimeout>;
  protected readonly taskApps = viewChild(TaskAppsComponent);
  private readonly taskTerminal = viewChild(TaskTerminalComponent);
  protected readonly mac = inject(ELEVENEX_BRIDGE).platform === 'darwin';
  protected readonly appsVisible = computed(() => this.panel() === 'apps' || !!this.taskApps()?.hasActiveApp());
  /** The conversation can be read, and nothing can run in it. */
  protected readonly workspaceUnavailable = computed(() => {
    const state = this.store.selectedTask()?.state;
    return state === 'failed' || state === 'preparing' || state === 'finishing';
  });
  protected readonly progressCard = computed(() => {
    const task = this.nav.taskId();
    return this.leads.cards().find(c => c.task === task || c.children.some(w => w.task === task))
      // The branch of a goal in another repository has a task of its own.
      ?? (this.leads.goal()?.repos?.some(r => r.task === task) ? this.leads.current() : undefined);
  });
  protected readonly panelName = computed(() => {
    const task = this.panelTask();
    return task && (this.leads.goal()?.repos?.length ?? 0) > 1 ? `${task.name} · ${task.repoName}` : task?.name;
  });
  protected readonly tools = computed<readonly PanelToolItem[]>(() => {
    const tools = PANEL_TOOLS.filter(item =>
      (item.id !== 'apps' || this.appsVisible()) && (item.id !== 'progress' || this.progressCard() || this.panel() === 'progress'));
    return tools.map(item => {
      if (item.id === 'artefacts' && this.artefacts.unread()) return { ...item, badge: { label: 'New artefacts' } };
      if (item.id === 'browser') {
        const selected = this.nav.taskId(), known = this.panelIntents.browserTasks();
        const state = this.taskBrowser()?.store.state();
        if (state && state.taskId === selected && state.scopeId === this.store.scopeId() && state.agentRequests?.length)
          return { ...item, badge: { count: state.agentRequests.length, tone: 'attention', label: 'Browser needs your input' } };
        if (selected !== null && (known.has(selected) || this.taskBrowser()?.tabs().some(tab => tab.url)))
          return { ...item, badge: { label: 'Open browser tabs' } };
      }
      if (item.id === 'apps' && this.taskApps()?.hasActiveApp()) return { ...item, badge: { label: 'Active apps' } };
      if (item.id === 'terminal' && this.taskTerminal()?.store.snapshot()?.terminals.some(row => row.exitCode !== null && row.exitCode !== 0))
        return { ...item, badge: { tone: 'danger', label: 'A terminal exited with an error' } };
      return item;
    });
  });
  protected readonly panelConversation = computed(() => {
    const id = this.nav.taskId();
    return Number(this.store.tasks().find(task => task.id === String(id))?.sessions.find(row => !row.local && row.kind !== 'native-agent')?.id) || null;
  });
  protected readonly paletteActions = computed<readonly PanelCommandAction[]>(() => [
    ...(this.history.back() ? [{ id: 'back', label: 'Go back', detail: 'Previous place', icon: 'back', shortcut: 'Alt ←' }] : []),
    ...(this.history.forward() ? [{ id: 'forward', label: 'Go forward', detail: 'Next place', icon: 'forward', shortcut: 'Alt →' }] : []),
    ...(this.panelConversation() && !this.nav.chatMatches() ? [{ id: 'chat', label: 'Open task conversation', detail: this.panelTask()?.name, icon: 'chat' }] : []),
    ...(this.nav.taskId() !== null ? [{ id: 'pin', label: this.nav.pinned() ? 'Unpin panel and follow chat' : 'Pin panel to task', detail: this.panelTask()?.name, icon: this.nav.pinned() ? 'link' : 'lock' }] : []),
    ...(!this.shell()?.compact() ? [{ id: 'wide', label: this.nav.wide() ? 'Return to chat' : 'Expand side panel', icon: this.nav.wide() ? 'shrink' : 'expand' }] : []),
  ]);
  protected railTool(tool: PanelTool): void {
    if (this.nav.open() && this.panel() === tool) this.closePanel();
    else this.access.tool(tool);
  }
  protected openPlace(place: PanelPlace): void {
    this.palette.set(null);
    this.access.visit(place);
  }
  protected paletteAction(id: string): void {
    this.palette.set(null);
    if (id === 'chat') void this.openPanelChat();
    else if (id === 'pin') this.nav.pin(!this.nav.pinned());
    else if (id === 'back' || id === 'forward') void this.history.go(id === 'back' ? -1 : 1);
    else if (id === 'wide') { this.nav.setOpen(true); this.nav.setWide(!this.nav.wide()); }
  }
  protected async openPanelChat(): Promise<void> {
    const target = this.codeTarget();
    if (!target || this.store.offline()) return;
    const sessionId = this.panelConversation();
    if (!sessionId) return;
    const opened = await this.store.openSession(target.scopeId, { taskId: target.taskId, sessionId, projectId: this.panelTask()?.projectId });
    if (!opened || opened !== this.store.selected()) return;
    if (this.shell()?.compact()) this.closePanel();
  }
  protected onAppsIdle(): void {
    if (this.panel() !== 'apps') return;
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
    if (!task || this.panelTask()?.state !== 'ready') return null;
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
    if (!selected || this.store.offline() || selected.scopeId !== intent.scopeId ||
        selected.taskId !== intent.taskId || selected.sessionId !== intent.sessionId) return;
    this.access.visit({ taskId: intent.taskId, tool: 'code' });
    this.codeFile.set({ scopeId: intent.scopeId, taskId: intent.taskId, file: { path: intent.path, fromChat: true } });
  }
  protected reviewGoal(): void {
    const goal = this.leads.goal();
    if (!goal || !this.leads.lead()) return;
    // Builders return commits. The working tree is normally clean once their
    // work has joined the goal, so show the branch comparison in that case.
    if (this.store.shownGit()?.summary?.files) this.reviewWorkingTree();
    else this.access.visit({ taskId: goal.task, tool: 'changes' }, { comparison: 'branch' });
  }
  reviewWorkingTree(): void {
    const target = this.store.taskSelection();
    if (!target) return;
    this.reviewTarget.set({ ...target });
    this.access.visit({ taskId: target.taskId, tool: 'changes' });
  }
  review(target: ChatReviewTarget): void {
    const selected = this.store.selected();
    if (selected?.scopeId !== target.scopeId || selected.taskId !== target.taskId || selected.sessionId !== target.sessionId) return;
    this.reviewTarget.set(target); this.access.visit({ taskId: target.taskId, tool: 'changes' });
  }
  readonly terminalSelection = computed(() => this.readyTargetId() !== null ? this.codeTarget() : null);
  private readonly chatDrafts = inject(SessionChatDrafts);
  private composerFocusFrame?: number;
  private readonly terminalBridge = inject(ELEVENEX_BRIDGE);
  readonly terminalBrowser = linkedSignal<CodeTarget | null, TerminalBrowserIntent | null>({ source: this.codeTarget, computation: () => null });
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
    if (!selected || selected.scopeId !== question.scopeId || selected.taskId !== question.taskId || selected.sessionId !== question.sessionId || this.store.offline()) return;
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
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly preparationMachineId = computed(() => this.machine().id);

  constructor() {
    effect(() => {
      const current = this.leads.current(), task = this.store.taskSelection()?.taskId;
      // Before there is a plan it would only be an empty panel beside the conversation.
      if (current && (current.children.length || current.checks?.length) && task && this.store.chatOpen() && !this.leads.creating() && !this.handing() &&
        this.shell()?.compact() === false && !this.nav.pinned() && this.toolPreferences.shown('progress') && !this.store.restoring()) {
        untracked(() => this.store.offerProgress(task));
      }
    });
    this.panelIntents.requests.pipe(takeUntilDestroyed()).subscribe(intent => {
      if (this.active()) this.access.openIntent(intent);
    });
    let revealSequence = 0;
    const stopReveal = this.terminalBridge.onTaskBrowserRevealTask?.(async target => {
      const sequence = ++revealSequence;
      const current = () => sequence === revealSequence && this.active() &&
        target.scopeId === this.store.scopeId() && !this.store.offline();
      if (!current()) return;
      if (this.store.activeProject() !== 'all' && !this.nav.targets().some(row => row.id === target.taskId)) {
        await this.store.revealBrowserTask(target.taskId);
        if (!current() || this.store.selectedTask()?.id !== target.taskId) return;
      }
      this.access.visit({ taskId: target.taskId, tool: 'browser' }, target.handoff);
    });
    inject(DestroyRef).onDestroy(() => { revealSequence++; stopReveal?.(); });
    effect(() => {
      this.store.scopeId(); this.store.activeProject(); this.active();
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
    effect(() => {
      const target = this.store.offline() ? null : this.codeTarget();
      const visible = this.active() && this.panel() === 'artefacts' && (this.nav.open() || this.shell()?.panelPresent() === true);
      untracked(() => this.artefacts.connect(target, visible));
    });
    effect(() => {
      this.artefacts.document();
      this.artefactNotice.set('');
      this.copiedArtefactCode.set(null);
      clearTimeout(this.artefactCopyTimer);
    });
    // A render can finish before Browser reads the newly selected task.
    afterRenderEffect(() => {
      const pick = this.pendingPick();
      if (!pick) return;
      const browser = this.taskBrowser();
      if (!this.active() || this.store.offline() || !this.nav.open() || this.panel() !== 'browser' ||
          this.panelSession() !== pick.selection || !browser || browser.store.error()) {
        this.pendingPick.set(null);
        return;
      }
      const state = browser.store.state();
      if (state?.scopeId !== pick.selection.scopeId || state.taskId !== pick.selection.taskId ||
          browser.store.pending() || browser.sessionId() !== pick.selection.sessionId) return;
      this.pendingPick.set(null);
      untracked(() => void browser.beginElementPick(pick.tabId));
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
      if (compact) this.closePanel();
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
    // A new project is there to start something in.
    afterRenderEffect(() => {
      const projectId = this.store.projectCreated();
      if (!projectId || this.store.dialogOpen() || this.store.loading() || this.store.activeProject() !== String(projectId)) return;
      untracked(() => { this.store.projectCreated.set(null); this.startWriting(); });
    });
    this.followStart();
    inject(DestroyRef).onDestroy(() => {
      this.terminalBrowserOpening = undefined;
      clearTimeout(this.terminalCopyTimer);
      clearTimeout(this.artefactCopyTimer);
      this.startMotion.dispose();
      if (this.composerFocusFrame !== undefined) cancelAnimationFrame(this.composerFocusFrame);
    });
  }

  private followStart(): void {
    // Opening and reconnecting both start from an empty selection. Writing holds its place through them.
    let before = { scope: this.store.scopeId(), project: this.store.activeProject(), asked: false };
    effect(() => {
      const scope = this.store.scopeId(), project = this.store.activeProject(), settling = !scope || this.store.restoring(), shown = this.starting();
      const elsewhere = this.store.chatOpen() || !!this.store.pendingTask();
      this.leads.creating();
      untracked(() => {
        if (scope !== before.scope && (before.asked || shown && this.start.written())) this.kept.set(true);
        if (!settling && (this.kept() || shown && this.start.written() && !this.store.selected())) { this.leads.creating.set(true); this.kept.set(false); }
        // Another project in the rail is another place to start, not a way out. A conversation in it is one.
        else if (project !== before.project && before.asked && !settling && !elsewhere) this.leads.creating.set(true);
        before = { scope, project, asked: this.leads.creating() || settling && before.asked };
      });
    });
    effect(() => {
      if (this.offered() || this.store.opening() || !this.leads.known() || !this.leads.desk() || !this.goalless()) return;
      untracked(() => {
        this.offered.set(true);
        this.leads.offerStart();
      });
    });
    // A lead that has only begun has its conversation to show, and no result yet.
    const seen = new Set<number>();
    effect(() => {
      const card = this.leads.current(), goal = this.leads.goal(), mine = this.start.receipt()?.task;
      if (!card || !this.leads.lead() || seen.has(card.task) || card.task !== mine && !goal) return;
      seen.add(card.task);
      if (card.task === mine || !goal?.criteria.length && !goal?.workers.length && !goal?.question) untracked(() => this.leads.showTab('Conversation'));
    });
    // An older engine does not say that a lead comes. Its heading would move the text once more, so this waits for it.
    const waited = signal(false), prepared = computed(() => this.handing() && this.store.selectedTask()?.state !== 'preparing');
    effect(onCleanup => {
      waited.set(false);
      if (!prepared()) return;
      const timer = setTimeout(() => waited.set(true), 1200);
      onCleanup(() => clearTimeout(timer));
    });
    afterRenderEffect(() => {
      const chat = this.chat();
      if (!this.handing() || !chat?.store.state() || !chat.exchanges().length) return;
      // What went wrong is not kept waiting for a lead that does not come.
      if (!waited() && !this.firstMessage()?.error && !this.leads.begins() && !(this.leads.lead() && this.leads.goal() && this.leads.tab() === 'Conversation')) return;
      untracked(() => this.finishStart(chat));
    });
  }
  /** The same words stay where they were read, and settle under the heading that arrives above them. */
  private finishStart(chat: SessionChatComponent): void {
    const view = this.startView(), selected = this.store.selected(), from = view?.messageTop(), caret = view?.caret();
    const part = (selector: string) => this.root.querySelector<HTMLElement>('.main-content ' + selector);
    const to = part('ex-session-chat ex-message')?.getBoundingClientRect().top;
    const rest = this.start.release();
    if (selected && rest) this.chatDrafts.entry(selected).setText(rest);
    if (from !== undefined && to !== undefined) this.startMotion.glide(part('ex-session-chat ex-chat-scroll'), from - to);
    for (const heading of ['ex-lead-place .path', 'ex-lead-place .intro', 'ex-lead-place .record', 'ex-workspace-task-header']) this.startMotion.appear(part(heading));
    if (!caret) return;
    afterNextRender(() => {
      if (!this.active() || this.store.selected() !== selected) return;
      chat.focusComposer();
      chat.composer()?.textarea()?.nativeElement.setSelectionRange(...caret);
    }, { injector: this.injector });
  }
  private startWriting(): void {
    this.leads.creating.set(true);
    afterNextRender(() => this.startView()?.write(), { injector: this.injector });
  }
  protected leaveStart(): void {
    this.leads.creating.set(false);
    afterNextRender(() => this.focusWriting(), { injector: this.injector });
  }
  protected async actOnFirstMessage(): Promise<void> {
    const task = this.store.selectedTask(), selected = this.store.selected();
    const text = task && await this.start.actOn(task);
    if (!text || !selected || this.store.selected() !== selected) return;
    const entry = this.chatDrafts.entry(selected), rest = entry.text();
    entry.setText(text + (rest ? '\n\n' + rest : ''));
    this.focusWriting();
  }

  private readonly taskBrowser = viewChild(TaskBrowserComponent);
  private readonly pendingPick = signal<{ selection: ChatSelection; tabId?: string } | null>(null);
  pickBrowserElement(request: ChatSelection & { tabId?: string }): void {
    const selected = this.store.selected();
    if (!selected || selected.scopeId !== request.scopeId || selected.taskId !== request.taskId || selected.sessionId !== request.sessionId) return;
    this.access.visit({ taskId: request.taskId, tool: 'browser' });
    this.pendingPick.set({ selection: selected, tabId: request.tabId });
  }
  protected readonly chat = viewChild(SessionChatComponent);
  protected readonly canMentionArtefact = computed(() => this.nav.chatMatches() && this.chat()?.canStageArtefact() === true);

  protected showProgress(): void {
    const taskId = this.store.taskSelection()?.taskId;
    if (taskId && this.leads.current()) this.access.visit({ taskId, tool: 'progress' });
  }

  protected askCheck(check: string): void {
    const chat = this.chat();
    if (!chat) return;
    if (chat.store.draft()) this.leads.notice.set('Your draft still has its original context. Send or clear it before asking about a check.');
    else this.leads.about.set(check);
    chat.focusComposer();
  }

  protected openLeadTrial(address: TaskArtefactAddress): void {
    const selection = this.store.selected(), goal = this.leads.goal();
    if (!goal || !selection || !this.leads.lead() || this.store.offline() || !this.active()) return;
    if (selection.taskId === address.taskId) {
      this.openChatArtefact({ ...selection, address });
      return;
    }
    const proof = goal.proof;
    if (proof?.task !== address.taskId || !proof.checks.some(c => c.proof?.kind === 'shots' &&
      c.proof.shots.some(s => s.id === address.id && s.version === address.revision))) return;
    this.access.visit({ taskId: proof.task, tool: 'artefacts' });
    this.artefacts.connect({ scopeId: selection.scopeId, taskId: proof.task }, true);
    this.artefacts.select(address);
  }

  openChatArtefact(intent: ChatSelection & { readonly address: TaskArtefactAddress }): void {
    const selected = this.store.selected();
    if (!this.active() || this.store.offline() ||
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
  closePanel(): void { this.codeFile.set(null); this.nav.setOpen(false); }
  togglePanel(): void { if (this.nav.open()) this.closePanel(); else this.nav.setOpen(true); }

  /** Plain keys belong to the Desk and to goals. A field, a tool or a focused control keeps its own. */
  private leadKey(event: KeyboardEvent): boolean {
    const target = event.target;
    if (target instanceof HTMLElement) {
      if (target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"],[role="combobox"],[shellPanel],[data-chat-anchor]')) return false;
      // Enter and Space press what has the focus. On the picked option Enter takes it, and the link
      // that led to this page has nothing left to do, so Enter belongs to the page already.
      const control = target.closest('button,a,summary,[role="button"],[role="menuitem"]');
      if (control && (event.key === ' ' || event.key === 'Enter' && !control.matches('.option[aria-checked="true"], [aria-current="page"]'))) return false;
    }
    this.leads.keys.next(event);
    if (!event.defaultPrevented && event.key.toLowerCase() === 'n' && !event.repeat) {
      event.preventDefault();
      this.startWriting();
    }
    return event.defaultPrevented;
  }

  shortcut(event: KeyboardEvent): void {
    if (!this.active() || this.root.closest('[hidden]') || event.defaultPrevented || event.isComposing ||
      this.palette() || this.store.dialogOpen() ||
      document.querySelector('.cdk-overlay-container :is([role="dialog"], [role="menu"]), ex-commit-panel [role="dialog"]')) return;
    const key = event.key.toLowerCase();
    const modifier = event.metaKey || event.ctrlKey;
    if (event.getModifierState('AltGraph')) return;
    if (key === 'escape' && !modifier && !event.altKey && !this.nav.wide() &&
      !(event.target instanceof HTMLElement && event.target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"],[role="combobox"],[shellPanel]')) &&
      this.leads.up()) { event.preventDefault(); return; }
    if (!modifier && !event.altKey && !this.nav.wide() && this.leadKey(event)) return;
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
        if (tool) { event.preventDefault(); this.access.tool(tool.id); }
      } else if (key === 'arrowup' || key === 'arrowdown') {
        const targets = this.nav.targets();
        if (targets.length < 2) return;
        event.preventDefault();
        const index = targets.findIndex(row => row.id === this.nav.taskId());
        this.access.selectTarget(targets[(index + (key === 'arrowdown' ? 1 : -1) + targets.length) % targets.length]!.id);
      }
      return;
    }
    if (!modifier) return;
    if ((key === 'n' || event.code === 'KeyN') && !this.leads.current() && event.altKey && !event.shiftKey && this.store.selectedTask() && !this.store.busy() && this.store.selectedTask()?.state === 'ready') {
      event.preventDefault(); void this.store.createSession(String(this.store.selectedTask()!.id));
    } else if (key === 'n' && !event.shiftKey && !event.altKey && this.store.projects().length) {
      event.preventDefault(); void this.store.openNewTask();
    } else if (event.shiftKey && key === 'r' && this.nav.taskId() !== null) {
      event.preventDefault(); this.access.tool('changes'); this.nav.setWide(!this.nav.wide());
    } else if (/^[0-9]$/.test(key) && !event.shiftKey && !event.altKey && !this.store.busy()) {
      const projectId = key === '0' ? 'all' : this.store.projects()[Number(key) - 1]?.id;
      if (projectId) { event.preventDefault(); void this.store.selectProject(projectId, this.leads.creating() ? { restoreSession: false } : {}); }
    }
  }
}
