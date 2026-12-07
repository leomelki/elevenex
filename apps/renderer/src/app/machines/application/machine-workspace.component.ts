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
  providers: [WorkspaceStore, ArtefactStore, SessionChatDrafts, SessionChatClient, SessionChatOutbox, WorkspaceWritingJournal, LeadsStore, DecisionsStore, LeadsWorkspace, LeadNotifier, WorkStartController],
  imports: [LeadViewComponent, LeadPanelComponent, LeadOwnerLineComponent, LeadMoveReceiptComponent, DecisionQueueViewComponent, WorkStartViewComponent, TaskAppsComponent, ArtefactsComponent, CodePanelComponent, TaskBrowserComponent, TaskTerminalComponent, AutoHeightDirective, FoldComponent, OpensWhenBackComponent, SessionChatReviewComponent, SessionChatComponent, AppShellComponent, AutoHeightDirective, ButtonComponent, FoldComponent, IconComponent, SkeletonComponent, StatusGlyphComponent, WorkspacePanelsComponent, WorkspaceProjectRailComponent, WorkspaceNavigationComponent, WorkspaceTaskHeaderComponent, WorkspaceDialogsComponent, WorkspaceOnboardingComponent, WorkspaceTaskSetupComponent],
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
  protected readonly leadsMain = computed(() => { const view = this.leads.main(); return view && view.scopeId === this.leads.scopeId() ? view : null; });
  protected readonly leadPanel = computed(() => {
    if (this.queueLead() !== null) return true;
    const lead = this.leadsMain()?.kind === 'lead' ? this.leads.selectedLead() : null;
    const pending = lead?.startupPending ?? !!this.leads.selectedDetail()?.startup;
    return !!lead && lead.state !== 'closed' && lead.sessionId !== null && !pending;
  });
  /** While the queue is open, the side panel follows its current decision's lead (plan §4.5). */
  protected readonly queueLead = computed(() => this.leadsMain()?.kind === 'queue' ? this.leadsModel.queueLeadId() : null);
  /** Task panels say nothing about a queue item without a lead, or WorkStart; keep the panel closed meanwhile. */
  protected readonly shellPanelOpen = computed(() => this.panelOpen() && !(this.leadsMain() && !this.leadPanel()));
  protected readonly leadsModel = inject(LeadsWorkspace);
  private readonly workStart = inject(WorkStartController);
  /** Starts system notifications for this workspace (plan §4.14); inert on desktops without them. */
  protected readonly leadNotifier = inject(LeadNotifier);
  /** The selected task's lead, when the sidebar shows it under one (plan §4.5). */
  protected readonly selectedTaskLead = computed(() => { const lead = this.leadsModel.selectedSessionLead(); return lead && !this.leadsMain() ? lead.leadId : null; });
  /** The Tasks tab is a view choice for led tasks; other panels keep the persisted workspace state. */
  // Opening a different led task shows its lead's plan first; any other panel request (code, review, terminal) wins.
  private readonly tasksTabChosen = linkedSignal<{ readonly lead: number | null; readonly panel: string }, boolean>({
    source: () => ({ lead: this.selectedTaskLead(), panel: this.panel() }),
    computation: (source, previous) => !previous || previous.source.lead !== source.lead ? source.lead !== null
      : previous.source.panel !== source.panel ? false : previous.value,
  });
  protected readonly panelView = computed(() => this.selectedTaskLead() !== null && this.tasksTabChosen() ? 'tasks' : this.panel());
  choosePanel(panel: string): void {
    if (panel === 'tasks') { this.tasksTabChosen.set(true); return; }
    this.tasksTabChosen.set(false);
    this.store.selectPanel(panel);
  }
  openSessionDecision(): void {
    const decisionId = this.leadsModel.selectedSessionLead()?.decisionId;
    if (decisionId != null) this.leads.open('queue', { key: 'decision:' + decisionId });
  }
  /** Lifecycle of the open session's workspace while it isn't simply ready. */
  protected readonly workspaceNotice = computed(() => { const task = this.store.selectedTask(); return task ? workspaceTaskSignal(task) : null; });
  readonly outbox = inject(SessionChatOutbox);
  readonly writingJournal = inject(WorkspaceWritingJournal);
  readonly browserWindowContext = computed<TaskBrowserWindowContext | null>(() => {
    const task = this.store.selectedTask(); if (!task) return null;
    const project = this.store.projects().find(project => project.id === String(task.projectId));
    return {
      taskName: task.name,
      projectName: task.projectName ?? project?.name ?? '',
      ...(project?.logo ? { projectImage: project.logo } : {}),
      branchName: task.branchName,
      stage: this.store.selectedTaskStage(),
      hue: project?.hue ?? 'steel',
      machineName: this.machine().name,
    };
  });
  readonly panelOpen = this.store.panelOpen;
  readonly panel = this.store.panel;
  protected readonly terminalVisible = computed(() => this.active() && this.panelOpen() && this.panel() === 'terminal');
  readonly wideReview = this.store.wideReview;
  protected readonly artefacts = inject(ArtefactStore);
  private readonly shell = viewChild(AppShellComponent);
  protected readonly artefactNotice = signal('');
  protected readonly copiedArtefactCode = signal<string | null>(null);
  private artefactCopyTimer?: ReturnType<typeof setTimeout>;
  protected readonly taskApps = viewChild(TaskAppsComponent);
  protected onAppsIdle(): void {
    if (this.panel() !== 'apps') return;
    this.store.selectPanel('changes');
    this.store.appLink.set(null);
  }
  readonly agentFocus = signal<AgentChatFocus | null>(null);
  readonly agentNavigationBusy = signal(false);
  readonly agentNavigationError = signal('');
  private readonly returnOrigins = new Map<number, { readonly parent: number; readonly itemId?: string }>();
  private agentScope: string | null = null;
  readonly codeFile = signal<CodeFileIntent | null>(null);
  readonly codeTarget = computed<CodeTarget | null>(() => { const selected = this.store.taskSelection(); return selected ? { scopeId: selected.scopeId, taskId: selected.taskId } : null; }, { equal: (a, b) => a?.scopeId === b?.scopeId && a?.taskId === b?.taskId });
  readonly reviewTarget = signal<ChatReviewTarget | CodeTarget | null>(null);
  readonly selectedReview = computed(() => {
    const target = this.reviewTarget(), selected = this.store.selected();
    const task = this.codeTarget();
    if (target && 'turnId' in target && selected && target.scopeId === selected.scopeId &&
        target.taskId === selected.taskId && target.sessionId === selected.sessionId) return target;
    if (!this.store.taskReviewAvailable() || !task || this.store.selectedTask()?.state !== 'ready') return null;
    return target && !('turnId' in target) && target.taskId === task.taskId && target.scopeId === task.scopeId ? target : task;
  });
  openCode(review: CodeTarget, path: string): void {
    const target = this.codeTarget();
    if (!target || this.selectedReview() !== review || !this.panelOpen() || this.panel() !== 'changes' ||
        this.store.offline() || review.scopeId !== target.scopeId || review.taskId !== target.taskId) return;
    this.codeFile.set({ ...target, file: { path, fromChanges: true } });
    this.store.selectPanel('code');
    this.panelOpen.set(true);
    this.wideReview.set(true);
  }
  openChatFile(intent: CodeTarget & { readonly sessionId: number; readonly path: string }): void {
    const selected = this.store.selected(), target = this.codeTarget();
    if (!target || this.store.offline() || selected?.scopeId !== intent.scopeId ||
        selected.taskId !== intent.taskId || selected.sessionId !== intent.sessionId ||
        target.scopeId !== intent.scopeId || target.taskId !== intent.taskId) return;
    this.codeFile.set({ ...target, file: { path: intent.path, fromChat: true } });
    this.store.selectPanel('code');
    this.panelOpen.set(true);
  }
  reviewWorkingTree(): void {
    const target = this.codeTarget();
    if (!target) return;
    this.reviewTarget.set({ ...target });
    this.store.selectPanel('changes');
    this.panelOpen.set(true);
  }
  review(target: ChatReviewTarget): void {
    this.reviewTarget.set(target); this.store.selectPanel('changes'); this.panelOpen.set(true);
  }
  readonly terminalSelection = computed(() => { const selected = this.store.taskSelection(); return selected ? { scopeId: selected.scopeId, taskId: selected.taskId } : null; });
  private readonly chatDrafts = inject(SessionChatDrafts);
  private composerFocusFrame?: number;
  private readonly terminalBridge = inject(ELEVENEX_BRIDGE);
  readonly terminalBrowser = signal<TerminalBrowserIntent | null>(null);
  readonly selectedTerminalBrowser = computed(() => { const intent = this.terminalBrowser(), selected = this.store.selected(); return intent && selected?.scopeId === intent.scopeId && selected.taskId === intent.taskId ? intent : null; });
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
    const selected = this.store.selected();
    if (!selected || selected.scopeId !== question.scopeId || selected.taskId !== question.taskId || this.store.offline()) return;
    const entry = this.chatDrafts.entry(selected);
    const context = `Help me understand this terminal failure.\n\nCommand: ${question.command.slice(0, 4096)}\nExit code: ${question.code}\n\nTerminal output (last 80 lines, bounded):\n${question.output.slice(-8000)}`;
    const text = entry.text();
    entry.setText((text ? text + '\n\n' : '') + context);
    this.wideReview.set(false);
    if (this.composerFocusFrame !== undefined) cancelAnimationFrame(this.composerFocusFrame);
    this.composerFocusFrame = requestAnimationFrame(() => {
      this.composerFocusFrame = undefined;
      const current = this.store.selected();
      if (current?.scopeId === selected.scopeId && current.taskId === selected.taskId && current.sessionId === selected.sessionId) this.focusWriting();
    });
  }
  openTerminalPort(intent: TerminalBrowserIntent, copy = false): void {
    const selected = this.store.selected();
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
    // Opening a lead shows its Tasks side view on wide windows (plan §4.5). An empty plan
    // keeps the chat's room; the panel opens once, when the lead's first task appears.
    // Below 1280px the chat keeps the room; the header's progress opens the panel on demand.
    let shownLead: number | null = null, awaitingTasks = false;
    effect(() => {
      const view = this.leadsMain(), leadId = view?.kind === 'lead' ? view.leadId : null;
      const hasTasks = leadId !== null && (this.leads.details().get(leadId)?.entries.length ?? 0) > 0;
      if (leadId !== shownLead) {
        shownLead = leadId;
        awaitingTasks = leadId !== null && !hasTasks;
        if (leadId !== null) untracked(() => { this.wideReview.set(false); this.panelOpen.set(hasTasks && matchMedia('(min-width: 1280px)').matches); });
      } else if (awaitingTasks && hasTasks) {
        awaitingTasks = false;
        untracked(() => { if (!this.panelOpen()) this.panelOpen.set(matchMedia('(min-width: 1280px)').matches); });
      }
    });
    effect(() => {
      const target = this.store.taskArtefactsAvailable() && !this.store.offline() ? this.store.taskSelection() : null;
      const visible = this.active() && this.panel() === 'artefacts' && (this.panelOpen() || this.shell()?.panelPresent() === true);
      untracked(() => this.artefacts.connect(target, visible));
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
      const compact = matchMedia('(max-width: 700px)').matches;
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
    this.browserAttention();
    void this.taskBrowser()?.beginElementPick(request.tabId);
  }
  private readonly chat = viewChild(SessionChatComponent);
  protected readonly canMentionArtefact = computed(() => this.chat()?.canStageArtefact() === true);

  openChatArtefact(intent: ChatSelection & { readonly address: TaskArtefactAddress }): void {
    const selected = this.store.selected();
    if (!this.store.taskArtefactsAvailable() || !this.active() || this.store.offline() ||
        selected?.scopeId !== intent.scopeId || selected.taskId !== intent.taskId || selected.sessionId !== intent.sessionId ||
        intent.address.taskId !== selected.taskId) return;
    this.store.selectPanel('artefacts');
    this.panelOpen.set(true);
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
    if (matchMedia('(max-width: 700px)').matches) this.closePanel();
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
    const document = this.artefacts.document(), target = this.store.taskSelection();
    if (!document || document.artefact.taskId !== target?.taskId || this.store.offline() ||
        !this.panelOpen() || this.panel() !== 'artefacts') return null;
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
      if (matchMedia('(max-width: 700px)').matches && this.panelOpen()) this.panelOpen.set(false);
      this.agentFocus.set({
        selection: selected, action: intent.action, from: source.sessionId,
        itemId: intent.itemId ?? (intent.action === 'return' && prior?.parent === selected.sessionId ? prior.itemId : undefined),
      });
    } finally {
      this.agentNavigationBusy.set(false);
    }
  }
  browserAttention(): void { this.store.selectPanel('browser'); this.panelOpen.set(true); }
  browserContext(intent: BrowserComposerIntent): void {
    const selected = this.store.selected();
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
  closePanel(): void { this.codeFile.set(null); this.panelOpen.set(false); this.wideReview.set(false); }
  togglePanel(): void { if (this.panelOpen()) this.closePanel(); else this.panelOpen.set(true); }

  /** A decision's source link opens the agent session at the turn that asked. */
  openLeadSource(target: SourceTarget): void {
    const scope = this.leads.scopeId();
    if (!scope) return;
    this.leads.closeMain();
    void this.store.openSession(scope, { taskId: Number(target.taskId), sessionId: Number(target.sessionId) });
  }
  setStartMode(mode: 'task' | 'lead'): void { this.leads.open('start', { mode }); }

  shortcut(event: KeyboardEvent): void {
    if (!this.active() || this.root.closest('[hidden]') || event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey) || this.store.dialogOpen() || document.querySelector('.cdk-overlay-container [role="dialog"], ex-commit-panel [role="dialog"]')) return;
    const key = event.key.toLowerCase();
    if ((key === 'n' || event.code === 'KeyN') && event.altKey && !event.shiftKey && this.store.selectedTask() && !this.store.busy() && this.store.selectedTask()?.state === 'ready') {
      event.preventDefault(); void this.store.createSession(String(this.store.selectedTask()!.id));
    } else if ((key === 'l' || key === 'n') && !event.shiftKey && !event.altKey && this.leads.scopeId() && this.store.projects().length) {
      // With Leads on, one New opens WorkStart: ⌘N in Task mode, ⌘L in Lead mode (plan §4.10).
      event.preventDefault(); this.leads.open('start', { mode: key === 'l' ? 'lead' : 'task' });
    } else if (key === 'i' && !event.shiftKey && !event.altKey && this.leads.scopeId()) {
      event.preventDefault(); this.leads.open('queue');
    } else if (key === 'n' && !event.shiftKey && !event.altKey && this.store.projects().length) {
      event.preventDefault(); void this.store.openNewTask();
    } else if (event.shiftKey && key === 'r' && this.store.selected()) {
      event.preventDefault(); this.store.selectPanel('changes');
      const wide = !this.wideReview(); this.panelOpen.set(true); this.wideReview.set(wide);
    } else if (/^[0-9]$/.test(key) && !event.shiftKey && !event.altKey && !this.store.busy()) {
      const projectId = key === '0' ? 'all' : this.store.projects()[Number(key) - 1]?.id;
      if (projectId) { event.preventDefault(); void this.store.selectProject(projectId); }
    }
  }
}
