import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { Subject } from 'rxjs';
import { workspaceNavigationLimits } from '@elevenex/shared';
import type {
  BackendResult, EnvironmentContext, EnvironmentSelection, SessionAgentReference, WorkspaceActivity, WorkspaceBranch, WorkspaceChange, WorkspaceCreateProject,
  WorkspaceGitSummary, WorkspaceProject, WorkspaceProjectDetail, WorkspaceProjectSession, WorkspaceRepository, WorkspaceSession, WorkspaceTask, WorkspaceTaskRecovery,
  WorkspaceViewState,
} from '@elevenex/shared';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { sameBackendData } from '../backend/same-backend-data';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import type { Machine } from '../machines';
import type { ConversationMention } from '../conversation';
import type { NativeAgentNavigation } from '../session-chat/native-agent-navigation';
import { SessionChatDrafts, SessionDraft } from '../session-chat/session-chat-drafts';
import { SessionChatOutbox } from '../session-chat/session-chat-outbox';
import { ArtefactStore } from '../artefacts/artefact-store';
import { projectFace, type CreateProjectIntent, type FolderProvider, type ProjectAppearance, type ProjectNameProvider } from '../projects';
import {
  branchFromTitle, type BranchInfo, type CreatedTask, type PlannedTask, type Project, type ProjectMark, type StatusCounts, type SummaryStatus, type TaskBranchSearch,
  type TaskOutline, type TaskRepository, type TaskSession, type TaskSessionDisclosure, type TaskSessionHistoryRequest, type TaskStage,
} from '../tasks';
import { WorkspaceFollower, type Followed } from './workspace-follower';
import { nativeAgentRowId, WorkspaceNativeAgents } from './workspace-native-agents';
import { WorkspaceOutline, type OutlineQuery } from './workspace-outline';
import { WorkspaceResume } from './workspace-resume';
import { WorkspaceSessionCreation } from './workspace-session-creation';
import { WorkspaceSessionOutbox } from './workspace-session-outbox';
import { TaskOutlines } from './workspace-task-outline';
import { WorkspaceTaskOutbox, type WaitingTask } from './workspace-task-outbox';
import { WorkspaceWritingJournal } from './workspace-writing-journal';
import { workspaceTaskStage, type WorkspaceSelection } from './workspace.models';

interface SessionRemovalIntent {
  readonly taskId: string;
  readonly session: Pick<TaskSession, 'id' | 'status' | 'activeChildAgents'>;
}

const rememberedPanelLimit = 64;
const noRows: readonly TaskSession[] = [];
const quiet: WorkspaceActivity = { running: 0, attention: 0, projects: {} };

/** What the window shows of a workspace and what a person does in it. Pages are bounded, and
 * resource IDs never outlive their scope. */
@Injectable()
export class WorkspaceStore {
  private readonly backend = inject(BackendClientService);
  private readonly api = inject(BACKEND_API);
  private readonly document = inject(DOCUMENT);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly machineState = signal<Machine | null>(null);
  private readonly enabled = signal(false);
  private readonly projectRecords = signal<readonly WorkspaceProject[]>([], { equal: sameBackendData });
  /** How much goes on, in all projects. */
  readonly activity = signal<WorkspaceActivity>(quiet, { equal: sameBackendData });
  private readonly outline = new WorkspaceOutline(this.api);
  private readonly follower = new WorkspaceFollower(this.api, change => this.changed(change), message => this.error.set(message));
  /** Tasks whose terminals changed, and tasks whose apps did. */
  private readonly terminalNews = new Subject<number>();
  readonly terminalChanges = this.terminalNews.asObservable();
  private readonly appNews = new Subject<number>();
  readonly appChanges = this.appNews.asObservable();
  private readonly leadNews = new Subject<WorkspaceChange>();
  readonly leadChanges = this.leadNews.asObservable();
  readonly deskQuestion = signal<string | null>(null);
  private readonly rememberedDesks = new Set<string>();

  showDesk(question: string | null = this.deskQuestion()): void {
    this.leaveResume();
    this.linkedSessionRequest++;
    this.closeNativeAgent();
    this.localSessionId.set(null);
    this.pendingTaskId.set(null);
    this.chosen.set(null);
    this.deskQuestion.set(question);
    this.rememberedDesks.add(this.activeProject());
    this.setPanelOpen(false);
  }

  private readonly taskNews = new Subject<WorkspaceTask>();
  /** Tasks as they are now, also those outside the page. */
  readonly taskChanges = this.taskNews.asObservable();
  /** Counts how often everything was read again, after a gap in what the engine tells. */
  readonly readings = signal(0);
  private readonly detail = signal<WorkspaceProjectDetail | null>(null);
  private readonly chosen = signal<WorkspaceSelection | null>(null);
  private linkedSessionRequest = 0;
  private navigationIntent = 0;
  private readonly projectSessions = signal<readonly WorkspaceProjectSession[]>([]);
  private readonly collapsedTaskIds = signal<ReadonlySet<string>>(new Set());
  readonly collapsedTasks = this.collapsedTaskIds.asReadonly();
  private readonly resume = inject(WorkspaceResume, { optional: true }) ?? new WorkspaceResume(inject(ELEVENEX_BRIDGE));
  readonly resumeError = this.resume.error.asReadonly();
  readonly restoring = signal(false);
  private readonly workspacePanelOpen = signal(false);
  private readonly openPanelTaskIds = signal<ReadonlySet<number>>(new Set());
  readonly panelOpen = computed(() => {
    const taskId = this.taskSelection()?.taskId;
    return taskId === undefined ? this.workspacePanelOpen() : this.openPanelTaskIds().has(taskId);
  });
  private readonly workspacePanel = signal<WorkspaceViewState['panel']>('changes');
  private readonly taskPanels = signal<ReadonlyMap<number, WorkspaceViewState['panel']>>(new Map());
  private readonly requestedPanel = new Subject<WorkspaceViewState['panel']>();
  readonly panelRequests = this.requestedPanel.asObservable();
  readonly panel = computed<WorkspaceViewState['panel']>(() => {
    const taskId = this.taskSelection()?.taskId;
    return taskId ? this.taskPanels().get(taskId) ?? 'changes' : this.workspacePanel();
  });
  /** Reuse metadata from the current navigation window before reading a panel-only target. */
  taskRecord(taskId: number): WorkspaceTask | null { return this.outline.task(taskId); }
  /** Rows in the current bounded window, including loaded nested and archived sessions. */
  readonly taskRows = this.outline.tasks;
  readonly conversations = this.outline.conversations;
  taskProvider(taskId: number): string | undefined { return this.sessionsOf(taskId)[0]?.provider; }
  private sessionsOf(taskId: number): readonly WorkspaceSession[] { return this.outline.conversations().get(taskId)?.rows ?? []; }
  readonly wideReview = linkedSignal({ source: () => this.taskSelection()?.taskId, computation: () => false });
  private resumeContext: EnvironmentContext | null = null;
  private resumeLoaded = false;
  private resumeNavigationCancelled = false;
  readonly navigationEpoch = signal(0);
  readonly followSessionReveals = signal(true);
  private readonly artefacts = inject(ArtefactStore, { optional: true });
  readonly restoreTerminal = signal(false);
  readonly terminalLink = signal<(WorkspaceSelection & { readonly runId: string }) | null>(null);
  readonly appLink = signal<(WorkspaceSelection & { readonly runId: string }) | null>(null);
  private showingWorkspace = false;
  readonly sessionDisclosures = signal<ReadonlyMap<string, TaskSessionDisclosure>>(new Map());
  readonly sessionArchiveUndo = signal<{ readonly scopeId: string; readonly session: WorkspaceSession; readonly group?: boolean } | null>(null);
  readonly scopeId = signal<string | null>(null);
  readonly offline = computed(() => !!this.scopeId() && (this.backend.state().scope?.id !== this.scopeId() || this.restoring() && !!this.chosen() && this.chosen()?.scopeId !== this.scopeId()));
  readonly asOf = signal<number | null>(null);
  readonly asOfLabel = computed(() => { const at = this.asOf(); return at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''; });
  private readonly journal = inject(WorkspaceWritingJournal, { optional: true });
  private readonly taskOutbox = new WorkspaceTaskOutbox(this.api, scope => this.valid(scope), this.journal);
  readonly waitingTasks = this.taskOutbox.items;
  private readonly sessionOutbox = new WorkspaceSessionOutbox(this.api, scope => this.valid(scope), this.journal);
  readonly waitingSessions = this.sessionOutbox.items;
  removeWaitingSession(id: string): void { this.sessionOutbox.remove(id); }
  readonly editingTask = signal<CreatedTask | null>(null);
  private uncertainTaskRequest: string | null = null;
  private machineIdentity = '';
  private inFlightMutations = 0;
  private editingWaitingTask: WaitingTask | null = null;
  private outageTasks: readonly WorkspaceTask[] | null = null;
  private suspended = false;
  private readonly drafts = inject(SessionChatDrafts, { optional: true });
  private readonly outbox = inject(SessionChatOutbox, { optional: true });
  readonly activeProject = signal('all');
  readonly filter = signal<SummaryStatus | null>(null);
  readonly closed = signal(false);
  readonly loading = signal(false);
  /** A task without a conversation to show yet: it is being set up, or needs a person. */
  private readonly pendingTaskId = signal<number | null>(null);
  readonly pendingTask = computed(() => this.outline.task(this.pendingTaskId()));
  readonly busy = signal(false);
  readonly mutationUncertain = signal(false);
  readonly error = signal<string | null>(null);
  readonly dialog = signal<'project' | 'task' | 'settings' | 'delete' | null>(null);
  readonly dialogOpen = signal(false);
  readonly dialogFrom = signal<HTMLElement | null>(null);
  readonly dialogKey = signal(0);
  /** A successful creation asks the view to focus its visible next action. */
  readonly projectCreated = signal<number | null>(null);
  readonly settingsAdding = signal(false);
  readonly closeUndo = signal<{ readonly scopeId: string; readonly task: WorkspaceTask } | null>(null);
  readonly archiveUndo = signal<{ readonly scopeId: string; readonly project: WorkspaceProject } | null>(null);
  readonly projectsCursor = signal<string | null>(null);
  /** There are projects before these, and tasks before these. */
  readonly projectPage = signal(false);
  readonly tasksCursor = this.outline.next.asReadonly();
  readonly taskPage = this.outline.earlier.asReadonly();
  readonly branches = signal<ReadonlyMap<string, readonly BranchInfo[]>>(new Map());
  readonly baseBranches = signal<ReadonlyMap<string, readonly BranchInfo[]>>(new Map());
  readonly branchLoading = signal(false);
  readonly branchSearchFailed = signal(false);
  readonly draftTaskRepository = signal<string | undefined>(undefined);
  private readonly defaultBranches = signal<ReadonlyMap<string, string>>(new Map());
  readonly machine = this.machineState.asReadonly();
  readonly selected = this.chosen.asReadonly();
  private readonly localSessionId = signal<string | null>(null);
  private readonly sessionRenderIds = signal<ReadonlyMap<number, string>>(new Map());
  private readonly sessionCreation = new WorkspaceSessionCreation(this.api, scope => this.valid(scope), (starting, session) => {
    this.drafts?.adopt({ scopeId: starting.scopeId, taskId: starting.taskId, sessionId: session.id }, starting.draft);
    this.sessionRenderIds.update(ids => new Map([...ids, [session.id, starting.id] as const].slice(-400)));
    if (!this.outline.task(starting.taskId)) return;
    this.outline.putSession(session);
    // Completing a background creation must never take selection back from navigation.
    if (this.selectedCreation()?.id === starting.id) {
      this.chooseSession({ scopeId: starting.scopeId, taskId: session.taskId, sessionId: session.id });
      this.localSessionId.set(null);
    }
  }, taskId => this.drafts?.start(taskId) ?? new SessionDraft());
  readonly selectedCreation = computed(() => this.sessionCreation.items().find(item => item.id === this.localSessionId() && !this.closed() && !!this.outline.task(item.taskId)) ?? null);
  readonly selectedCreationKey = computed(() => this.selectedCreation()?.id ?? this.sessionRenderIds().get(this.chosen()?.sessionId ?? 0) ?? null);
  private readonly nativeAgents = new WorkspaceNativeAgents();
  private readonly nativeAgentRows = computed(() => new Map([...this.outline.conversations()].map(([taskId, { rows }]) => {
    const agents = this.nativeAgents.rows(this.scopeId(), taskId, new Set(rows.map(session => session.id)));
    return [taskId, agents.length ? agents : noRows];
  })));
  private readonly nativeSelection = signal<{ readonly owner: WorkspaceSelection; readonly agent: NativeAgentNavigation } | null>(null);
  readonly selectedNativeAgent = computed(() => {
    const selected = this.nativeSelection(), parent = this.chosen();
    if (!selected || !parent || selected.owner.scopeId !== this.scopeId() ||
        parent.taskId !== selected.owner.taskId || parent.sessionId !== selected.owner.sessionId ||
        parent.scopeId !== selected.owner.scopeId || this.selectedCreation()) return null;
    return this.nativeAgents.find(parent.scopeId, parent.taskId, nativeAgentRowId(parent.sessionId, selected.agent.agentId))?.agent ?? null;
  });
  readonly selectedSessionId = computed(() => {
    const native = this.selectedNativeAgent(), parent = this.chosen();
    return native && parent ? nativeAgentRowId(parent.sessionId, native.agentId) :
      this.selectedCreation()?.id ?? parent?.sessionId.toString() ?? null;
  });
  readonly chatOpen = computed(() => !!this.selectedCreation() || !!this.chosen());
  readonly taskSelection = computed(() => {
    const target = this.selectedCreation() ?? this.chosen();
    return target ? { scopeId: target.scopeId, taskId: target.taskId } : null;
  }, { equal: (a, b) => a?.scopeId === b?.scopeId && a?.taskId === b?.taskId });
  readonly projects = computed<readonly Project[]>(() => this.projectRecords().map(project => ({
    id: String(project.id), ...this.projectMarks().get(project.id)!, ...this.activity().projects[project.id] ?? { running: 0, attention: 0 },
  })));
  private readonly projectMarks = computed<ReadonlyMap<number, ProjectMark>>(() => new Map(this.projectRecords().map(project =>
    [project.id, projectFace({ name: project.name, ...project.appearance })])));
  readonly allProjectActivity = this.activity.asReadonly();
  readonly selectedProject = computed(() => this.projectRecords().find(project => String(project.id) === this.activeProject()) ?? null);
  readonly selectedTask = computed(() => this.outline.task(this.taskSelection()?.taskId));
  readonly selectedTaskStage = computed(() => { const task = this.selectedTask(); return task ? workspaceTaskStage(task) : 'active'; });
  readonly selectedTaskHasActivity = computed(() => this.sessionsOf(this.taskSelection()?.taskId ?? 0).some(session =>
    session.status === 'running' || session.status === 'attention' || !!session.commandCount || !!session.activeChildAgents?.length));
  readonly selectedSession = computed(() => {
    const selection = this.chosen();
    return selection && this.outline.session(selection.taskId, selection.sessionId);
  });
  readonly repositories = computed<readonly WorkspaceRepository[]>(() => this.detail()?.repositories.items ?? []);
  readonly taskRepositories = computed<readonly TaskRepository[]>(() => this.repositories().map(repo => ({ id: String(repo.id), name: repo.name, path: repo.path, base: this.defaultBranches().get(String(repo.id)) ?? repo.defaultBase ?? undefined })));
  private readonly outlines = new TaskOutlines();
  /** Of tasks whose project is on another page. */
  private readonly otherMarks = new Map<string, ProjectMark>();
  private markOf(task: WorkspaceTask): ProjectMark {
    const known = this.projectMarks().get(task.projectId) ?? this.otherMarks.get(task.projectName);
    if (known) return known;
    const mark = projectFace({ name: task.projectName });
    if (this.otherMarks.size >= 200) this.otherMarks.clear();
    this.otherMarks.set(task.projectName, mark);
    return mark;
  }
  readonly tasks = computed<readonly TaskOutline[]>(() => {
    const known = this.outline.conversations(), native = this.nativeAgentRows(), creations = this.sessionCreation.items();
    const renderIds = this.sessionRenderIds(), scope = this.scopeId();
    return this.outlines.of(this.outline.tasks().map(task => {
      const starting = creations.filter(item => item.taskId === task.id).map(item => ({ id: item.id, renderId: item.id, title: 'New session', status: 'queued' as const,
        local: true, fresh: true, meta: item.status === 'creating' ? 'Creating…' : item.status === 'unknown' ? 'Check creation' : 'Try again' }));
      return { task, known: known.get(task.id), project: this.markOf(task), renderIds, scope,
        native: native.get(task.id) ?? noRows, starting: starting.length ? starting : noRows };
    }));
  });
  /** Only loaded navigation windows participate; mentioning never scans the repository. */
  readonly sessionMentionItems = computed<readonly ConversationMention[]>(() => this.tasks()
    .flatMap(task => [...task.sessions, ...(task.archive?.sessions ?? [])].filter(session => !session.local && session.kind !== 'native-agent').map(session => ({
      id: session.id, kind: 'session' as const, label: session.title, status: session.status, meta: task.title,
    }))).slice(0, 50));
  readonly counts = computed<StatusCounts>(() => {
    const counts = { attention: 0, running: 0, review: 0, done: 0 };
    for (const task of this.tasks()) {
      if (task.stage === 'closed') continue;
      for (const session of task.sessions) {
        const status = session.status === 'failed' ? 'attention' : session.status;
        if (status === 'attention' || status === 'running' || status === 'review' || status === 'done') counts[status]++;
      }
    }
    return counts;
  });
  /** Counts readings of the whole workspace, and of the list of tasks. */
  private revision = 0;
  private listRevision = 0;
  /** Counts the lists that somebody asked for. Reading the same one again is not going elsewhere. */
  private listChoice = 0;
  private disposed = false;
  private branchTimer?: ReturnType<typeof setTimeout>;
  private branchRevision = 0;
  private taskRequestId: string = crypto.randomUUID();
  /** The workspace was read in this scope. Before that nothing can be changed. */
  private opened = false;
  private projectCompletion: { readonly scope: string; readonly projectId: number } | null = null;

  constructor() {
    effect(() => { const saved = this.journal?.restored(); if (saved) untracked(() => { this.taskOutbox.restore(saved.tasks); this.sessionOutbox.restore(saved.sessions ?? []); }); });
    effect(() => {
      const scope = this.backend.state().scope;
      const machine = this.machineState();
      const matches = machine && scope && (machine.kind === 'local' ? scope.environment.kind === 'local' : scope.environment.kind === 'remote' && scope.environment.hostId === machine.id);
      const next = this.enabled() && matches ? scope.id : null;
      untracked(() => {
        if (next === this.scopeId() && !this.suspended) return;
        if (!next && this.scopeId() && (!scope || !this.enabled())) {
          this.suspend(); return;
        }
        if (next && this.suspended) this.recover(next);
        else this.reset(next);
        if (next) void this.refresh();
      });
    });
    // A gap that was heard of while something else was being read.
    effect(() => { if (!this.loading() && !this.restoring()) untracked(() => void this.reread()); });
    // What the window shows is what it follows.
    effect(() => {
      const scope = this.scopeId(), task = this.taskSelection()?.taskId;
      const followed: Followed | null = scope && !this.offline() && !this.visibility.hidden() ? { scope, task } : null;
      untracked(() => this.follower.follow(followed));
    });
    // Resume the conversation that opened setup, even when it is nested or older.
    effect(() => {
      const task = this.pendingTask(), scope = this.scopeId();
      if (task?.state !== 'ready' || !scope) return;
      const saved = this.rememberedSession(this.activeProject());
      const previous = saved?.taskId === task.id ? this.outline.session(task.id, saved.sessionId) : null;
      const session = previous ?? this.sessionsOf(task.id).filter(row => row.parentSessionId === undefined).at(-1);
      if (session) untracked(() => {
        this.pendingTaskId.set(null);
        this.chooseSession({ scopeId: scope, taskId: task.id, sessionId: session.id });
      });
    });
    effect(() => {
      const scope = this.scopeId(), environment = this.backend.state().scope?.environment;
      if (!scope || !environment || this.restoring() || this.loading() || this.busy()) return;
      this.saveView(scope, environment);
    });
    inject(DestroyRef).onDestroy(() => {
      this.saveBeforeExit();
      this.taskOutbox.dispose(); this.sessionOutbox.dispose(); this.sessionCreation.dispose();
      this.disposed = true; this.revision++; this.listRevision++; clearTimeout(this.rereadTimer);
      for (const subject of [this.requestedPanel, this.terminalNews, this.appNews, this.taskNews]) subject.complete();
      this.follower.close(); this.stopBranchSearch();
    });
  }

  /** What the engine tells, in the order it happened. */
  private changed(change: WorkspaceChange): void {
    const scope = this.scopeId();
    if (!scope || !this.valid(scope)) return;
    // Everything may be different. Names of projects are shown in many places.
    if (change.reset || change.projects) { this.unread++; void this.reread(); }
    if (change.activity) this.activity.set(change.activity);
    this.outline.apply(change);
    this.leadNews.next(change);
    this.keepSelection(change);
    if (change.git || change.gitFailed) this.shownGit.set({ summary: change.git ?? null });
    for (const task of change.tasks) this.taskNews.next(task);
    for (const task of change.terminals) this.terminalNews.next(task);
    for (const task of change.apps) this.appNews.next(task);
    this.artefacts?.invalidate(scope, change.reset ? null : change.artefacts);
    const opened = change.opened.at(-1), selected = this.selected();
    // Only somebody who is looking is shown what an agent just opened.
    if (opened && selected?.taskId === opened.taskId && selected.sessionId === opened.sessionId && this.showingWorkspace &&
        this.followSessionReveals() && !this.dialogOpen() && this.document.hasFocus()) this.openTerminal({ ...selected, runId: opened.runId });
  }

  /** The checkout of the shown task, once the engine has told; `summary` is null if it could not be read. */
  readonly shownGit = linkedSignal<string, { readonly summary: WorkspaceGitSummary | null } | null>({
    source: () => { const shown = this.taskSelection(); return `${shown?.scopeId}/${shown?.taskId}`; }, computation: () => null,
  });

  /** Conversations that this window is archiving or deleting. It decides itself what to show next. */
  private removing: ReadonlySet<number> = new Set();
  /** A conversation that was deleted, or whose task is not in this list any more, cannot stay open. */
  private keepSelection(change?: WorkspaceChange): void {
    const chosen = this.chosen();
    if (chosen && (!this.outline.task(chosen.taskId) || change?.gone.includes(chosen.sessionId) && !this.removing.has(chosen.sessionId))) this.chosen.set(null);
    const pending = this.pendingTaskId();
    if (pending !== null && !this.outline.task(pending)) {
      this.pendingTaskId.set(null);
      if (change?.tasks.some(task => task.id === pending && task.state === 'finished')) this.error.set('This task has been closed. Select another task to continue.');
    }
  }

  private suspend(): void {
    if (this.suspended) return;
    this.suspended = true; this.asOf.set(Date.now()); this.outageTasks = this.outline.tasks();
    this.outbox?.connect(null); this.taskOutbox.connect(null); this.sessionOutbox.connect(null);
    this.closeUndo.set(null); this.archiveUndo.set(null); this.sessionArchiveUndo.set(null);
    this.revision++; this.listRevision++; this.stopBranchSearch();
    if (this.inFlightMutations) { this.mutationUncertain.set(true); this.error.set('The last change is unconfirmed. Check its outcome when the machine is back.'); }
    this.busy.set(false); this.loading.set(false);
  }
  private recover(scope: string): void {
    const previous = this.scopeId()!;
    const pending = this.pendingTask();
    const selection = this.chosen() ?? (!pending && !this.closed() && !this.selectedCreation()
      ? this.rememberedSession(this.activeProject()) : undefined);
    this.resumeContext ??= { projectId: this.activeProjectId(), taskId: selection?.taskId ?? pending?.id ?? null,
      sessionId: selection?.sessionId ?? null, draft: '', cursor: null, workspace: this.viewState() };
    this.suspended = false; this.opened = false;
    this.restoring.set(true);
    this.drafts?.rebind(previous, scope);
    this.sessionCreation.rebind(previous, scope);
    this.outline.rebind(scope);
    this.scopeId.set(scope);
  }

  connect(machine: Machine, active: boolean, showingWorkspace = active): void {
    this.showingWorkspace = showingWorkspace;
    if (!active || this.machineState()?.id !== machine.id) this.saveBeforeExit();
    const identity = JSON.stringify([machine.id, machine.address, machine.key]);
    if (this.machineIdentity && this.machineIdentity !== identity) { this.reset(null); this.outbox?.clear(); this.taskOutbox.clear(); this.sessionOutbox.clear(); }
    if (this.machineIdentity !== identity) {
      const environment: EnvironmentSelection = machine.kind === 'local' ? { kind: 'local' } : { kind: 'remote', hostId: machine.id };
      this.drafts?.selectMachine(environment);
      void this.journal?.open(environment);
    }
    this.machineIdentity = identity;
    this.machineState.set(machine); this.enabled.set(active);
  }

  private saveBeforeExit(): void {
    const scope = this.scopeId(), environment = this.backend.state().scope?.environment;
    if (scope && environment && !this.restoring() && !this.loading()) {
      untracked(() => { this.saveView(scope, environment); this.resume.flushBeforeExit(); });
    }
  }

  openTerminal(link: WorkspaceSelection & { readonly runId: string }): void {
    const selected = this.selected();
    if (!this.valid(link.scopeId) || this.offline() || selected?.scopeId !== link.scopeId ||
      selected.taskId !== link.taskId || selected.sessionId !== link.sessionId) return;
    this.terminalLink.set(link);
    this.selectPanel('terminal');
    this.setPanelOpen(true);
  }
  openApp(link: WorkspaceSelection & { readonly runId: string }): void {
    const selected = this.selected();
    if (!this.valid(link.scopeId) || this.offline() || selected?.scopeId !== link.scopeId ||
      selected.taskId !== link.taskId || selected.sessionId !== link.sessionId) return;
    this.appLink.set(link);
    this.selectPanel('apps');
    this.setPanelOpen(true);
  }
  setPanelOpen(open: boolean): void {
    if (!open) this.wideReview.set(false);
    const taskId = this.taskSelection()?.taskId;
    if (taskId === undefined) {
      this.workspacePanelOpen.set(open);
      return;
    }
    this.openPanelTaskIds.update(ids => {
      if (ids.has(taskId) === open) return ids;
      const next = new Set(ids);
      if (open) next.add(taskId);
      else next.delete(taskId);
      if (next.size > workspaceNavigationLimits.openPanels) next.delete(next.values().next().value!);
      return next;
    });
  }
  /** Offer Progress only on the first visit. A saved view or an explicit
   * choice (including a closed panel) always takes precedence. */
  offerProgress(task: number): void {
    if (this.taskSelection()?.taskId !== task || this.panelOpen() || this.taskPanels().has(task)) return;
    this.selectPanel('progress');
    this.setPanelOpen(true);
  }
  selectPanel(panel: string): void {
    this.restoreTerminal.set(false);
    if (panel === 'terminal' || panel === 'changes' || panel === 'artefacts' || panel === 'code' || panel === 'browser' || panel === 'apps' || panel === 'progress') {
      this.setPanel(panel, this.taskSelection()?.taskId);
      this.requestedPanel.next(panel);
    }
  }

  private setPanel(panel: WorkspaceViewState['panel'], taskId?: number): void {
    // Keep a useful untargeted panel if a restored conversation no longer exists.
    if (panel !== 'progress' && (panel !== 'apps' || taskId === undefined)) this.workspacePanel.set(panel);
    if (taskId === undefined) return;
    this.taskPanels.update(previous => {
      if (previous.get(taskId) === panel) return previous;
      const next = new Map(previous);
      next.delete(taskId);
      next.set(taskId, panel);
      if (next.size > rememberedPanelLimit) next.delete(next.keys().next().value!);
      return next;
    });
  }

  /** Read everything that is shown. Also how a person asks whether an unconfirmed change was made. */
  async refresh(): Promise<void> {
    const scope = this.scopeId();
    if (!scope) return;
    const revision = ++this.revision;
    this.loading.set(true); this.error.set(null);
    if (!this.resumeLoaded) {
      const environment = this.backend.state().scope?.environment;
      if (!environment) return;
      const context = await this.resume.load(environment, () => this.current(scope, revision));
      if (!this.current(scope, revision)) return;
      this.resumeLoaded = context !== null;
      if (context && !this.resumeNavigationCancelled) {
        this.resumeContext = context; this.restoring.set(true); this.applyView(context);
      }
    }
    const saved = this.restoring() ? this.resumeContext : null;
    const { unread } = this;
    const wanted = this.chosen() ?? (this.pendingTaskId() !== null ? { taskId: this.pendingTaskId()!, sessionId: null }
      : saved?.taskId ? { taskId: saved.taskId, sessionId: saved.sessionId } : this.closed() || this.selectedCreation() ? null : this.rememberedSession(this.activeProject()) ?? null);
    const done = await this.readWorkspace(scope, revision, wanted);
    if (!this.current(scope, revision)) return;
    if (done) {
      if (this.unread === unread) this.unread = 0;
      const selected = this.chosen();
      if (saved && selected?.taskId === saved.taskId && this.panelOpen()) this.wideReview.set(!!saved.workspace?.wideReview);
      this.resumeContext = null; this.restoring.set(false); this.asOf.set(null);
      this.mutationUncertain.set(false);
      this.outbox?.connect(scope); this.taskOutbox.connect(scope); this.sessionOutbox.connect(scope);
    }
    this.loading.set(false);
  }

  /** Changes that the stream did not bring in full. It goes on behind them, so nobody
   * tells of them again: they are owed until everything was read. */
  private unread = 0;
  private rereadTimer?: ReturnType<typeof setTimeout>;
  /** After a gap in the stream, without disturbing what the person does. */
  private async reread(): Promise<void> {
    clearTimeout(this.rereadTimer);
    const scope = this.scopeId(), { unread } = this;
    if (!scope || !unread || this.loading() || this.restoring()) return;
    const done = await this.readWorkspace(scope, this.revision, this.chosen() ?? (this.pendingTaskId() === null ? null : { taskId: this.pendingTaskId()!, sessionId: null }), true);
    // A later change is being read already.
    if (!this.valid(scope) || this.unread !== unread) return;
    if (done) this.unread = 0;
    else this.rereadTimer = setTimeout(() => void this.reread(), 5000);
  }

  /** Projects and tasks in one go. `wanted` is shown again if it still exists. */
  private async readWorkspace(scope: string, revision: number, wanted: { readonly taskId: number; readonly sessionId: number | null } | null, quietly = false): Promise<boolean> {
    const current = () => this.current(scope, revision);
    const list = this.listRevision, project = this.activeProjectId();
    this.readings.update(count => count + 1);
    const [projects, shown] = await Promise.all([
      this.read(scope, () => this.api.workspaceProjects(scope, { limit: 50, ...(project === null ? {} : { project }) }), current, quietly),
      this.showTasks(this.near(wanted), { quietly, part: true, accept: () => current() && (!quietly || this.listRevision === list + 1) }),
    ]);
    let changes = shown;
    if (!projects || !current()) return false;
    this.projectRecords.set(projects.items); this.projectsCursor.set(projects.nextCursor); this.projectPage.set(projects.earlier);
    this.activity.set(projects.activity);
    if (project !== null && !projects.items.some(item => item.id === project) && this.activeProjectId() === project) {
      // Archived or deleted meanwhile.
      this.activeProject.set('all');
      changes = await this.showTasks(this.near(null), { quietly, part: true, accept: current });
    }
    if (!changes) return false;
    this.follower.begin(scope, projects.changes, changes);
    if (!quietly) this.reselect(scope, wanted);
    return true;
  }

  /** The part of the current list that has this task and conversation. */
  private near(wanted: { readonly taskId: number; readonly sessionId: number | null } | null): OutlineQuery {
    return { projectId: this.activeProjectId(), state: this.closed() ? 'finished' : 'active',
      ...(wanted ? { task: wanted.taskId, ...(wanted.sessionId === null ? {} : { session: wanted.sessionId }) } : {}) };
  }

  /** Open what was open before, or say goodbye to it. */
  private reselect(scope: string, wanted: { readonly taskId: number; readonly sessionId: number | null } | null): void {
    if (!wanted || this.selectedCreation()) return;
    const { taskId, sessionId } = wanted, task = this.outline.task(taskId);
    if (task && sessionId !== null && this.outline.session(taskId, sessionId)) {
      this.pendingTaskId.set(null);
      const chosen = this.chosen();
      if (chosen?.scopeId !== scope || chosen.sessionId !== sessionId) this.chooseSession({ scopeId: scope, taskId, sessionId });
      return;
    }
    this.chosen.set(null);
    if (task && !this.closed() && (task.state !== 'ready' || task.setupIssue?.closeFailed)) this.pendingTaskId.set(taskId);
    else if (sessionId !== null) this.forgetSession({ taskId, sessionId, projectId: this.activeProjectId() });
  }

  private applyView(context: EnvironmentContext): void {
    this.activeProject.set(context.projectId === null ? 'all' : String(context.projectId));
    const view = context.workspace;
    if (!view) return;
    this.collapsedTaskIds.set(new Set(view.collapsedTaskIds?.map(String)));
    this.projectSessions.set(view.projectSessions ?? []);
    this.restoreTerminal.set(view.panel === 'terminal' && view.panelOpen);
    this.setPanel(view.panel, context.taskId ?? undefined);
    this.workspacePanelOpen.set(view.panelOpen);
    this.openPanelTaskIds.set(new Set(view.openPanelTaskIds ?? (view.panelOpen && context.taskId !== null ? [context.taskId] : [])));
    this.filter.set(view.closed ? null : view.filter);
  }

  private saveView(scope: string, environment: EnvironmentSelection): void {
    const selection = this.chosen(), pending = this.pendingTask();
    this.resume.save({ projectId: this.activeProjectId(),
      taskId: selection?.taskId ?? pending?.id ?? null, sessionId: selection?.sessionId ?? null,
      workspace: this.viewState(),
    }, environment, () => this.valid(scope));
  }

  private viewState(): WorkspaceViewState {
    return {
      panel: this.panel(), panelOpen: this.panelOpen(), wideReview: this.panelOpen() && this.wideReview(),
      openPanelTaskIds: [...this.openPanelTaskIds()],
      closed: this.closed(), filter: this.filter(),
      collapsedTaskIds: [...this.collapsedTasks()].map(Number), projectSessions: this.projectSessions(),
    };
  }

  private leaveResume(cancelSavedNavigation = true): void {
    if (cancelSavedNavigation) { this.resumeNavigationCancelled = true; this.navigationIntent++; }
    if (!this.restoring()) return;
    this.restoring.set(false); this.loading.set(false); this.resumeContext = null; this.revision++;
  }

  async nextProjects(): Promise<void> {
    const scope = this.scopeId(), cursor = this.projectsCursor();
    if (!scope || !cursor || this.loading()) return;
    this.loading.set(true);
    const result = await this.read(scope, () => this.api.workspaceProjects(scope, { limit: 50, cursor }));
    if (result) {
      this.projectRecords.set(result.items); this.projectsCursor.set(result.nextCursor); this.projectPage.set(result.earlier); this.activity.set(result.activity);
      this.activeProject.set('all');
      await this.loadTasks();
    }
    if (this.scopeId() === scope) this.loading.set(false);
  }

  async selectProject(id: string, options: { restoreSession?: boolean } = {}): Promise<void> {
    if (id !== 'all' && !this.projects().some(project => project.id === id)) return;
    const desk = this.rememberedDesks.has(id);
    const remembered = options.restoreSession === false || desk ? undefined : this.rememberedSession(id);
    if (desk) this.chosen.set(null);
    this.localSessionId.set(null);
    this.leaveResume();
    const scope = this.scopeId();
    if (scope && this.offline() && this.outageTasks) {
      this.pendingTaskId.set(null);
      this.activeProject.set(id); this.outline.narrow(this.outageTasks.filter(task => id === 'all' || String(task.projectId) === id));
      if (remembered && this.outline.session(remembered.taskId, remembered.sessionId)) {
        this.chosen.set({ scopeId: scope, taskId: remembered.taskId, sessionId: remembered.sessionId });
      } else if (remembered || !this.outline.task(this.chosen()?.taskId)) this.chosen.set(null);
      return;
    }
    const belongs = (task: WorkspaceTask) => workspaceTaskStage(task) !== 'closed' && (id === 'all' || String(task.projectId) === id);
    this.projectCreated.set(null);
    this.pendingTaskId.set(null); this.activeProject.set(id); this.filter.set(null); this.closed.set(false); this.detail.set(null);
    // Keep every matching row mounted while loading, including unselected tasks.
    // Removing survivors here makes Fold exit/re-enter and can lose local state.
    this.outline.narrow(this.outline.tasks().filter(belongs));
    if (!this.outline.task(this.chosen()?.taskId)) this.chosen.set(null);
    const intent = this.navigationIntent, target = remembered ?? this.chosen();
    const shown = await this.showTasks(this.near(target));
    // A pick in a surviving row meanwhile wins over the remembered conversation.
    if (shown && scope && remembered && intent === this.navigationIntent) this.reselect(scope, remembered);
  }

  async loadTasks(cursor?: string): Promise<void> {
    this.leaveResume();
    if (cursor) this.localSessionId.set(null);
    await this.showTasks({ ...this.near(cursor ? null : this.chosen()), ...(cursor ? { cursor } : {}) });
  }

  /** Read a page of tasks and show it: where the changes go on from there, or null if it
   * failed or something else was asked for meanwhile. A `part` of something larger does not
   * say when that is loaded. */
  private async showTasks(query: OutlineQuery, { quietly = false, part = false, accept = () => true }: { quietly?: boolean; part?: boolean; accept?: () => boolean } = {}): Promise<string | null> {
    const scope = this.scopeId();
    if (!scope) return null;
    const revision = ++this.listRevision;
    if (!quietly) this.listChoice++;
    const current = () => revision === this.listRevision && this.valid(scope) && accept();
    if (!quietly && !part) { this.loading.set(true); this.error.set(null); }
    try {
      const page = await this.read(scope, () => this.outline.show(query, current), current, quietly);
      if (!page || !current()) return null;
      this.opened = true;
      this.closed.set(page.state === 'finished');
      this.keepSelection();
      return page.changes;
    } finally {
      if (!quietly && !part && revision === this.listRevision && this.valid(scope)) this.loading.set(false);
    }
  }

  async revealBrowserTask(taskId: number): Promise<void> {
    const scope = this.scopeId(); if (!scope || this.offline()) return;
    if (this.selectedTask()?.id !== taskId) {
      this.leaveResume(); this.pendingTaskId.set(null); this.activeProject.set('all'); this.closed.set(false); this.filter.set(null);
      const selection = this.chosen();
      if (!await this.showTasks(this.near({ taskId, sessionId: null })) || this.chosen() !== selection && this.chosen() !== null) return;
      const session = this.sessionsOf(taskId)[0];
      if (!session) return;
      this.selectSession({ taskId: String(taskId), sessionId: String(session.id) });
    }
    this.selectPanel('browser'); this.setPanelOpen(true);
  }

  selectSession(selection: { readonly taskId: string; readonly sessionId: string }): void {
    const scope = this.scopeId();
    if (selection.sessionId.startsWith('native:')) {
      const entry = scope && this.nativeAgents.find(scope, Number(selection.taskId), selection.sessionId);
      if (!entry || !this.sessionsOf(entry.owner.taskId).some(row => row.id === entry.owner.sessionId)) return;
      if (this.chosen()?.sessionId !== entry.owner.sessionId)
        this.selectSession({ taskId: selection.taskId, sessionId: String(entry.owner.sessionId) });
      this.nativeSelection.set(entry);
      return;
    }
    const local = this.sessionCreation.items().find(item => item.id === selection.sessionId && String(item.taskId) === selection.taskId);
    if (local && this.outline.task(local.taskId)) {
      this.closeNativeAgent(); this.leaveResume(); this.pendingTaskId.set(null); this.chosen.set(null); this.localSessionId.set(local.id);
      this.setTaskCollapsed(selection.taskId, false); return;
    }
    const scopeId = this.scopeId(), taskId = Number(selection.taskId), sessionId = Number(selection.sessionId);
    if (!scopeId || !this.outline.session(taskId, sessionId)) return;
    this.closeNativeAgent();
    this.leaveResume();
    this.pendingTaskId.set(null);
    this.localSessionId.set(null);
    this.setTaskCollapsed(selection.taskId, false);
    this.chooseSession({ scopeId, taskId, sessionId });
  }

  setTaskCollapsed(taskId: string, collapsed: boolean): void {
    if (!this.outline.task(Number(taskId))) return;
    this.collapsedTaskIds.update(ids => {
      if (ids.has(taskId) === collapsed) return ids;
      if (collapsed) return new Set([...ids, taskId].slice(-workspaceNavigationLimits.collapsedTasks));
      const next = new Set(ids);
      next.delete(taskId);
      return next;
    });
  }

  private rememberedSession(project: string): WorkspaceProjectSession | undefined {
    const projectId = project === 'all' ? null : Number(project);
    return this.projectSessions().find(entry => entry.projectId === projectId);
  }

  private activeProjectId(): number | null {
    const project = this.activeProject();
    return project === 'all' ? null : Number(project);
  }

  private chooseSession(selection: WorkspaceSelection): void {
    this.rememberedDesks.delete(this.activeProject());
    this.chosen.set(selection);
    if (this.closed()) return;
    const projectId = this.activeProjectId();
    const previous = this.rememberedSession(this.activeProject());
    if (previous?.taskId === selection.taskId && previous.sessionId === selection.sessionId) return;
    this.projectSessions.update(entries => [
      ...entries.filter(entry => entry.projectId !== projectId),
      { projectId, taskId: selection.taskId, sessionId: selection.sessionId },
    ].slice(-workspaceNavigationLimits.projectSessions));
  }

  private forgetSession(selection: Pick<EnvironmentContext, 'projectId' | 'taskId' | 'sessionId'>): void {
    this.projectSessions.update(entries => entries.filter(entry =>
      entry.projectId !== selection.projectId || entry.taskId !== selection.taskId || entry.sessionId !== selection.sessionId));
  }

  observeNativeAgents({ source, agents, history }: { readonly source: WorkspaceSelection; readonly agents: readonly NativeAgentNavigation[]; readonly history: string }): void {
    const current = this.chosen();
    if (source.scopeId !== this.scopeId() || source.scopeId !== current?.scopeId ||
        source.taskId !== current.taskId || source.sessionId !== current.sessionId) return;
    const selected = this.selectedNativeAgent();
    this.nativeAgents.remember(source, agents, history, selected?.agentId);
    if (selected && !this.selectedNativeAgent()) this.closeNativeAgent();
  }

  openNativeAgent({ source, agent }: { readonly source: WorkspaceSelection; readonly agent: NativeAgentNavigation }): void {
    const current = this.chosen();
    if (source.scopeId !== this.scopeId() || source.scopeId !== current?.scopeId ||
        source.taskId !== current.taskId || source.sessionId !== current.sessionId) return;
    this.nativeAgents.remember(source, [agent], undefined, agent.agentId);
    this.nativeSelection.set({ owner: source, agent });
  }

  closeNativeAgent(): void { this.nativeSelection.set(null); }

  /** A chat link may point outside the loaded outline. Resolve its exact scoped row first. */
  async openLinkedSession(source: WorkspaceSelection, target: SessionAgentReference): Promise<WorkspaceSelection | null> {
    const { scopeId } = source;
    const taskId = target.taskId ?? source.taskId, sessionId = target.sessionId;
    if (!this.valid(scopeId) || this.offline() || this.chosen() !== source) return null;
    if (taskId === source.taskId && sessionId === source.sessionId) return source;
    return this.resolveSession(scopeId, source, taskId, sessionId);
  }

  private async resolveSession(scopeId: string, source: WorkspaceSelection | null, taskId: number, sessionId: number, projectId: number | null = null): Promise<WorkspaceSelection | null> {
    const request = ++this.linkedSessionRequest;
    const project = this.activeProject();
    const current = () => this.valid(scopeId) && request === this.linkedSessionRequest && project === this.activeProject() &&
      (this.chosen() === source || this.chosen() === null);
    if (this.outline.task(taskId)) {
      if (!this.outline.session(taskId, sessionId)) await this.outline.include(taskId, sessionId);
      if (!current()) return null;
    } else {
      this.listRevision++; this.listChoice++;
      // Without a state, the reply is of the list that has the task.
      const shown = await this.read(scopeId, () => this.outline.show({ projectId, task: taskId, session: sessionId }, page => current() &&
        page.items.some(row => row.id === taskId && row.sessions.items.some(session => session.id === sessionId))), current);
      if (!this.valid(scopeId) || request !== this.linkedSessionRequest) return null;
      if (shown) {
        this.leaveResume(); this.pendingTaskId.set(null);
        this.activeProject.set(projectId === null ? 'all' : String(projectId));
        this.filter.set(null); this.closed.set(shown.state === 'finished');
      } else if (this.error()) return null;
    }
    if (!this.outline.session(taskId, sessionId)) { this.error.set('This session is no longer available.'); return null; }
    this.selectSession({ taskId: String(taskId), sessionId: String(sessionId) });
    const selected = this.chosen();
    if (selected?.sessionId !== sessionId || selected.taskId !== taskId || selected.scopeId !== scopeId) return null;
    const parent = this.selectedSession()?.parentSessionId;
    if (parent) void this.outline.loadChildren(taskId, parent);
    return selected;
  }
  /**
   * Open a session from a tool or history, even outside the loaded sidebar page. A newer selection wins over pending reads.
   */
  async openSession(scopeId: string, target: { readonly taskId: number; readonly sessionId: number; readonly projectId?: number }): Promise<WorkspaceSelection | null> {
    const source = this.chosen();
    if (!this.valid(scopeId) || this.offline() || (source && source.scopeId !== scopeId)) return null;
    if (source?.taskId === target.taskId && source.sessionId === target.sessionId) return source;
    const project = this.activeProjectId();
    return this.resolveSession(scopeId, source, target.taskId, target.sessionId, target.projectId === project ? project : null);
  }
  openEmptyTask(id: string): void {
    const task = this.outline.task(Number(id));
    if (!task || !this.scopeId() || this.busy()) return;
    this.leaveResume();
    if (task.state === 'ready') { void this.createSession(id); return; }
    this.localSessionId.set(null); this.chosen.set(null); this.pendingTaskId.set(task.id);
  }

  async createSession(id: string): Promise<void> {
    const scope = this.scopeId(), taskId = Number(id);
    const task = this.outline.task(taskId);
    if (!scope || this.busy() || task?.state !== 'ready') return;
    const existing = this.sessionCreation.items().find(item => item.scopeId === scope && item.taskId === taskId);
    if (existing) { this.selectSession({ taskId: id, sessionId: existing.id }); return; }
    if (this.offline()) {
      if (this.journal && !this.journal.restored()) { this.error.set('Restoring waiting writing. Try again in a moment.'); return; }
      if (!this.sessionOutbox.enqueue(taskId, task.name)) this.error.set('Up to 10 sessions can wait in this window. Remove one first.');
      return;
    }
    if (!this.valid(scope) || !this.opened || this.restoring() || this.mutationUncertain()) return;
    const starting = this.sessionCreation.start(scope, taskId);
    if (!starting) { this.error.set('Up to 10 unfinished sessions can stay open. Resolve or discard one first.'); return; }
    this.leaveResume(); this.pendingTaskId.set(null); this.filter.set(null); this.chosen.set(null); this.localSessionId.set(starting.id);
    this.setTaskCollapsed(id, false);
    await this.sessionCreation.send(starting.id);
  }

  async retrySessionCreation(): Promise<void> {
    const starting = this.selectedCreation();
    if (!starting || this.offline() || this.restoring() || this.busy() || this.mutationUncertain()) return;
    await this.sessionCreation.retry(starting.id);
  }
  discardSessionCreation(): void {
    const starting = this.selectedCreation();
    if (!starting || starting.status === 'creating') return;
    this.sessionCreation.discard(starting.id); this.localSessionId.set(null);
    const previous = this.sessionsOf(starting.taskId).filter(row => row.parentSessionId === undefined).at(-1);
    if (previous) this.chooseSession({ scopeId: starting.scopeId, taskId: starting.taskId, sessionId: previous.id });
  }

  async deleteSession(intent: SessionRemovalIntent): Promise<boolean> {
    return this.removeSession(intent, true);
  }
  async archiveSession(intent: SessionRemovalIntent): Promise<boolean> {
    return this.removeSession(intent, false);
  }
  private async removeSession(intent: SessionRemovalIntent, deleting: boolean): Promise<boolean> {
    const scope = this.scopeId(), taskId = Number(intent.taskId), sessionId = Number(intent.session.id);
    const rows = this.sessionsOf(taskId), session = rows.find(row => row.id === sessionId);
    if (!scope || !session || this.busy() || (deleting && !session.canDelete)) return false;
    const { status, activeChildAgents } = intent.session;
    const confirmStop = status === 'running' || status === 'attention' || !!session.commandCount || !deleting && !!activeChildAgents?.length;
    const gone = new Set(rows.filter(row => row.id === sessionId || !deleting && row.parentSessionId === sessionId).map(row => row.id));
    this.busy.set(true); this.removing = gone;
    const done = await this.mutate(scope, () => deleting
      ? this.api.workspaceDeleteSession(scope, { taskId, sessionId })
      : this.api.workspaceArchiveSession(scope, { taskId, sessionId, confirmStop, includeChildren: true,
        ...(activeChildAgents?.length ? { stopAgents: activeChildAgents } : {}) }));
    this.removing = new Set();
    const selection = this.chosen(), selected = selection?.taskId === taskId && gone.has(selection.sessionId);
    if (!done && selected && !this.outline.session(taskId, selection.sessionId)) this.chosen.set(null);
    if (done) {
      if (deleting) this.drafts?.entry({ scopeId: scope, taskId, sessionId }).discard();
      this.closeUndo.set(null); this.archiveUndo.set(null);
      this.sessionArchiveUndo.set(deleting ? null : { scopeId: scope, session, group: !!session.childCount });
      if (selected) {
        const at = rows.findIndex(row => row.id === sessionId), rest = rows.filter(row => !gone.has(row.id));
        const next = rest.find(row => rows.indexOf(row) > at) ?? rest[0];
        if (next) this.chooseSession({ scopeId: scope, taskId, sessionId: next.id });
        else this.chosen.set(null);
      }
      // The engine may have told already: then they are in the archive, where they belong.
      this.outline.removeSessions(new Set(this.sessionsOf(taskId).filter(row => gone.has(row.id)).map(row => row.id)));
    }
    if (this.valid(scope)) this.busy.set(false);
    return !!done;
  }
  loadArchivedSessions({ taskId }: { readonly taskId: string }): Promise<void> { return this.outline.loadArchive(Number(taskId)); }
  async restoreSession(intent: { readonly taskId: string; readonly session: { readonly id: string } }): Promise<void> {
    const scope = this.scopeId(), taskId = Number(intent.taskId), sessionId = Number(intent.session.id);
    if (!scope || this.busy() || this.closed() || this.outline.session(taskId, sessionId)?.status !== 'archived') return;
    if (await this.restoreArchivedSession(scope, taskId, sessionId)) this.selectSession({ taskId: intent.taskId, sessionId: intent.session.id });
  }
  async undoSessionArchive(): Promise<void> {
    const undo = this.sessionArchiveUndo();
    if (!undo || !this.valid(undo.scopeId) || this.busy()) return;
    await this.restoreArchivedSession(undo.scopeId, undo.session.taskId, undo.session.id);
  }
  private async restoreArchivedSession(scope: string, taskId: number, sessionId: number): Promise<boolean> {
    this.busy.set(true);
    const restored = await this.mutate(scope, () => this.api.workspaceRestoreSession(scope, { taskId, sessionId }), row => this.outline.putSession(row));
    if (restored && this.sessionArchiveUndo()?.session.id === sessionId) this.sessionArchiveUndo.set(null);
    if (this.valid(scope)) this.busy.set(false);
    return !!restored && !!this.outline.task(taskId);
  }

  async loadSessionChildren({ taskId, sessionId, earlier }: { readonly taskId: string; readonly sessionId: string; readonly earlier?: boolean }): Promise<void> {
    const read = this.outline.conversations().get(Number(taskId))?.children.get(Number(sessionId))?.loaded;
    if (earlier || !read) await this.outline.loadChildren(Number(taskId), Number(sessionId));
  }
  async moveSession(intent: { readonly taskId: string; readonly sessionId: string; readonly parentSessionId: string | null }): Promise<void> {
    const scope = this.scopeId(), taskId = Number(intent.taskId), sessionId = Number(intent.sessionId);
    const parentSessionId = intent.parentSessionId === null ? null : Number(intent.parentSessionId);
    if (!scope || this.busy() || this.closed() || !this.outline.session(taskId, sessionId) ||
        parentSessionId !== null && !this.outline.session(taskId, parentSessionId)) return;
    this.busy.set(true);
    const moved = await this.mutate(scope, () => this.api.workspaceMoveSession(scope, { taskId, sessionId, parentSessionId }), row => this.outline.putSession(row));
    if (moved && parentSessionId !== null) void this.outline.loadChildren(taskId, parentSessionId);
    if (this.valid(scope)) this.busy.set(false);
  }

  setSessionDisclosure(taskId: string, disclosure: TaskSessionDisclosure | null): void {
    this.sessionDisclosures.update(records => {
      const next = new Map(records);
      next.delete(taskId);
      if (disclosure) next.set(taskId, disclosure);
      while (next.size > 200) {
        const oldest = next.keys().next().value;
        if (oldest !== undefined) next.delete(oldest);
      }
      return next;
    });
  }

  async loadOlderSessions({ taskId: id, cap, limit }: TaskSessionHistoryRequest): Promise<void> {
    const disclosure = this.sessionDisclosures().get(id);
    const ids = (await this.outline.loadOlder(Number(id), limit)).map(String);
    if (cap === null || !ids.length || this.sessionDisclosures().get(id) !== disclosure) return;
    this.setSessionDisclosure(id, {
      taskId: id, cap, hiddenIds: disclosure?.cap === cap ? disclosure.hiddenIds : [],
      batches: [...(disclosure?.cap === cap ? disclosure.batches ?? [] : []), ids],
    });
  }
  openNewProject(from: HTMLElement | null = null): void {
    if (!this.opened || !this.scopeId() || this.busy()) return;
    this.projectCompletion = null; this.projectCreated.set(null); this.dialogFrom.set(from); this.error.set(null);
    this.dialogKey.update(value => value + 1); this.dialog.set('project'); this.dialogOpen.set(true);
  }
  async openNewTask(projectId?: string): Promise<void> {
    if (this.editingWaitingTask) { this.taskOutbox.enqueue(this.editingWaitingTask); this.editingWaitingTask = null; this.editingTask.set(null); }
    const project = (projectId ? this.projectRecords().find(item => String(item.id) === projectId) : this.selectedProject()) ?? this.projectRecords()[0];
    const scope = this.scopeId();
    const choice = this.listChoice;
    if (!scope || !project || this.busy()) return;
    this.stopBranchSearch();
    this.editingTask.set(null);
    this.projectCompletion = null; this.projectCreated.set(null); this.dialogFrom.set(null);
    this.error.set(null);
    if (this.offline()) {
      if (this.detail()?.project.id !== project.id || !this.repositories().length) { this.error.set(`New task opens when ${this.machine()?.name ?? 'the machine'} is back. Repository choices have not loaded yet.`); return; }
      this.draftTaskRepository.set(this.initialTaskRepository(this.repositories()));
      this.taskRequestId = crypto.randomUUID(); this.editingTask.set(null); this.dialogKey.update(value => value + 1); this.dialog.set('task'); this.dialogOpen.set(true); return;
    }
    this.busy.set(true);
    const accept = () => this.valid(scope) && choice === this.listChoice;
    const detail = await this.read(scope, () => this.api.workspaceProject(scope, project.id), accept);
    if (detail && accept()) {
      const repoId = this.initialTaskRepository(detail.repositories.items);
      const page = repoId
        ? await this.read(scope, () => this.api.workspaceBranches(scope, { repoId: Number(repoId), limit: 50, includeRemote: true }), accept, true).catch(() => null)
        : null;
      if (accept()) {
        const branches = new Map<string, readonly BranchInfo[]>();
        if (repoId && page) branches.set(repoId, page.map(branchView));
        const base = page && defaultBranchRef(page);
        this.detail.set(detail);
        this.branches.set(branches);
        this.baseBranches.set(branches);
        this.defaultBranches.set(repoId && base ? new Map([[repoId, base]]) : new Map());
        this.draftTaskRepository.set(repoId);
        this.taskRequestId = crypto.randomUUID();
        this.dialogKey.update(value => value + 1);
        this.dialog.set('task');
        this.dialogOpen.set(true);
      }
    }
    if (this.scopeId() === scope) this.busy.set(false);
  }
  readonly branchesFor = (repoId: string): readonly BranchInfo[] => this.branches().get(repoId) ?? [];
  readonly basesFor = (repoId: string): readonly BranchInfo[] => this.baseBranches().get(repoId) ?? [];
  searchBranches(query: TaskBranchSearch | null): void {
    this.stopBranchSearch();
    const scope = this.scopeId(), dialog = this.dialogKey(), revision = this.branchRevision;
    if (!query || !scope || this.offline() || !this.dialogOpen() || !this.repositories().some(repo => String(repo.id) === query.repoId)) return;
    const accept = () => this.valid(scope) && revision === this.branchRevision && this.dialogKey() === dialog && this.dialogOpen();
    this.branchLoading.set(true);
    this.branchTimer = setTimeout(() => {
      this.branchTimer = undefined;
      const asked = this.api.workspaceBranches(scope, { repoId: Number(query.repoId), query: query.query.trim(), limit: 50, includeRemote: true });
      void asked.catch(() => null).then(reply => {
        if (!accept()) return;
        this.branchLoading.set(false);
        if (!reply?.ok) { this.branchSearchFailed.set(true); return; }
        const target = query.kind === 'base' ? this.baseBranches : this.branches;
        target.update(choices => new Map(choices).set(query.repoId, reply.value.map(branchView)));
        const base = defaultBranchRef(reply.value);
        if (base && this.defaultBranches().get(query.repoId) !== base) this.defaultBranches.update(bases => new Map(bases).set(query.repoId, base));
      });
    }, 160);
  }
  private initialTaskRepository(repos: readonly WorkspaceRepository[]): string | undefined {
    const selected = this.selectedTask()?.repoId;
    return (repos.find(repo => repo.id === selected) ?? repos[0])?.id.toString();
  }
  private stopBranchSearch(): void {
    clearTimeout(this.branchTimer);
    this.branchTimer = undefined;
    this.branchRevision++;
    this.branchLoading.set(false);
    this.branchSearchFailed.set(false);
  }
  /** Provider identity bounds the picker's cache to one backend scope. */
  readonly folderProvider = computed<FolderProvider>(() => {
    const scope = this.scopeId();
    return (query, signal) => this.readFolders(scope, query, signal);
  });
  readonly listFolders: FolderProvider = (query, signal) => this.readFolders(this.scopeId(), query, signal);
  readonly projectNameProvider = computed<ProjectNameProvider>(() => {
    const scope = this.scopeId();
    return async (name, signal) => {
      if (!scope || !this.valid(scope) || signal.aborted) throw new Error('Project name check interrupted.');
      const result = await this.api.workspaceProjectNameAvailability(scope, name);
      if (!this.valid(scope) || signal.aborted) throw new Error('Project name check interrupted.');
      if (!result.ok) throw new Error(result.error.message);
      return result.value.available;
    };
  });
  private async readFolders(scope: string | null, query: string, signal: AbortSignal) {
    if (!scope || !this.valid(scope) || signal.aborted) return [];
    // Abort superseded keystrokes before starting another directory read over IPC.
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, 140);
      signal.addEventListener('abort', finish, { once: true });
    });
    if (signal.aborted || !this.valid(scope)) return [];
    const result = await this.api.workspaceFolders(scope, { query, limit: 50 });
    if (signal.aborted || !this.valid(scope)) return [];
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }
  readonly draftProject = computed(() => this.detail()?.project ?? this.selectedProject());
  readonly draftProjectMark = computed(() => { const project = this.draftProject(); return projectFace({ name: project?.name ?? '', ...project?.appearance }); });
  closeDialog(): void {
    if (this.busy()) return;
    this.stopBranchSearch();
    if (this.editingWaitingTask) {
      this.taskOutbox.enqueue(this.editingWaitingTask);
      this.editingWaitingTask = null;
      this.taskOutbox.connect(this.offline() ? null : this.scopeId());
    }
    this.editingTask.set(null);
    this.projectCompletion = null;
    this.dialogOpen.set(false);
  }
  dialogClosed(): void {
    const completed = this.projectCompletion;
    this.projectCompletion = null;
    if (completed && this.valid(completed.scope) && !this.dialogOpen() && this.activeProject() === String(completed.projectId)) this.projectCreated.set(completed.projectId);
  }

  async checkWaitingTask(id: string): Promise<void> { const scope = this.scopeId(); if (scope && await this.taskOutbox.check(scope, id) && this.uncertainTaskRequest === id) { this.mutationUncertain.set(false); this.error.set(null); this.uncertainTaskRequest = null; } }
  removeWaitingTask(id: string): void { this.taskOutbox.remove(id); }
  editWaitingTask(id: string): void {
    if (this.busy()) return;
    const waiting = this.waitingTasks().find(item => item.id === id);
    if (waiting && !this.repositories().some(repo => repo.id === waiting.repoId)) { this.error.set('Open this task’s repository when the machine is back to edit it.'); return; }
    const item = this.taskOutbox.take(id);
    if (!item) return;
    this.editingWaitingTask = item; this.editingTask.set(item.draft); this.taskRequestId = item.id;
    this.dialogKey.update(value => value + 1); this.dialog.set('task'); this.dialogOpen.set(true);
  }

  async createTask(draft: CreatedTask, planned = false): Promise<void> {
    if (this.journal && !this.journal.restored()) { this.error.set('Restoring waiting writing. Keep this draft here until it is ready.'); return; }
    planned ||= this.editingWaitingTask?.planned ?? false;
    const scope = this.scopeId(), repo = draft.repo ? this.repositories().find(repo => String(repo.id) === draft.repo) : this.repositories()[0], choice = this.listChoice;
    if (!scope || !repo || this.busy()) return;
    if (this.offline() || this.editingWaitingTask) {
      if (this.waitingTasks().length >= 10) { this.error.set('Up to 10 tasks can wait in this window. Remove one first.'); return; }
      if (!this.taskOutbox.enqueue({ id: this.taskRequestId, draft, repoId: repo.id, projectId: repo.projectId, planned })) return;
      this.taskRequestId = crypto.randomUUID(); this.editingWaitingTask = null; this.editingTask.set(null); this.dialogOpen.set(false); this.taskOutbox.connect(this.offline() ? null : scope); return;
    }
    this.editingWaitingTask = null;
    this.busy.set(true);
    const requestId = this.taskRequestId, machineIdentity = this.machineIdentity;
    let dispatched = false;
    const task = await this.mutate(scope, () => {
      dispatched = true;
      return this.api.workspaceCreateTask(scope, { repoId: repo.id, name: draft.title, branchName: draft.branch, mode: draft.existing ? 'existing' : 'new', ...(draft.base ? { baseRef: draft.base } : {}), requestId });
    }, task => { if (choice === this.listChoice && !this.closed()) this.outline.putTask(task); });
    if (!task && dispatched && !this.disposed && machineIdentity === this.machineIdentity && (this.mutationUncertain() || !this.valid(scope))) {
      this.uncertainTaskRequest = requestId;
      this.taskOutbox.rememberUnknown({ id: requestId, draft, repoId: repo.id, projectId: repo.projectId, planned });
    }
    if (task && choice === this.listChoice) {
      if (planned) await this.mutate(scope, () => this.api.workspaceSetStage(scope, { taskId: task.id, stage: 'planned' }), row => this.outline.putTask(row));
      this.dialogOpen.set(false);
      this.localSessionId.set(null); this.chosen.set(null);
      const project = String(task.projectId), here = !!this.outline.task(task.id) && this.activeProject() === project;
      this.activeProject.set(project); this.closed.set(false);
      if (here || await this.showTasks(this.near({ taskId: task.id, sessionId: null }))) this.pendingTaskId.set(task.id);
    }
    if (this.scopeId() === scope) this.busy.set(false);
  }

  async planTask(draft: PlannedTask): Promise<void> {
    const repo = this.repositories().find(repo => String(repo.id) === draft.repo) ?? this.repositories()[0];
    const existing = !!draft.existing && !!draft.branch;
    const base = draft.base ?? (repo ? this.defaultBranches().get(String(repo.id)) ?? repo.defaultBase : null);
    const branch = draft.branch || branchFromTitle(draft.title) || 'task';
    await this.createTask({ ...draft, branch, existing, base: existing ? null : base ?? null }, true);
  }

  async setStage(stage: TaskStage): Promise<void> {
    if (stage === 'closed') { await this.closeTask(); return; }
    const scope = this.scopeId(), task = this.selectedTask();
    if (!scope || !task || this.busy()) return;
    this.busy.set(true);
    await this.mutate(scope, () => this.api.workspaceSetStage(scope, { taskId: task.id, stage }), row => this.outline.putTask(row));
    if (this.scopeId() === scope) this.busy.set(false);
  }

  async createProject(intent: CreateProjectIntent): Promise<void> {
    const scope = this.scopeId(), first = intent.project.repos[0];
    if (!scope || !first || this.busy()) return;
    const laterProject = this.dialog() === 'project' && this.dialogOpen() && this.projectRecords().length > 0;
    const dialogKey = this.dialogKey();
    this.busy.set(true);
    const draft = intent.project;
    const request: WorkspaceCreateProject = {
      name: draft.name,
      path: first.path,
      additionalPaths: draft.repos.slice(1).map(repo => repo.path),
      repositorySetup: draft.repos.map(repo => ({
        path: repo.path,
        ...(repo.clone ? { clone: repo.clone } : {}),
        ...(repo.initialize ? { initialize: true } : {}),
      })),
      appearance: {
        look: draft.look,
        hue: draft.hue,
        ...(draft.emoji ? { emoji: draft.emoji } : {}),
        ...(draft.icon ? { icon: draft.icon } : {}),
        ...(draft.image ? { image: draft.image } : {}),
      },
    };
    const project = await this.mutate(scope, () => this.api.workspaceCreateProject(scope, request));
    if (project) {
      this.pendingTaskId.set(null); this.localSessionId.set(null); this.chosen.set(null);
      this.activeProject.set(String(project.project.id)); this.closed.set(false);
      await this.refresh();
      if (!this.valid(scope)) return;
      this.busy.set(false);
      if (laterProject && this.dialogKey() === dialogKey && this.dialog() === 'project') this.projectCompletion = { scope, projectId: project.project.id };
      else this.projectCreated.set(project.project.id);
      this.dialogFrom.set(null); this.dialogOpen.set(false);
    }
    if (this.scopeId() === scope) this.busy.set(false);
  }

  async showClosed(closed = !this.closed()): Promise<void> {
    this.leaveResume();
    this.pendingTaskId.set(null); this.localSessionId.set(null); this.closed.set(closed); this.chosen.set(null);
    this.outline.narrow([]);
    await this.loadTasks();
  }
  async retryPreparation(recovery?: WorkspaceTaskRecovery): Promise<void> {
    const task = this.pendingTask(), scope = this.scopeId(), issue = task?.setupIssue;
    if (task?.state !== 'failed' || issue?.closeFailed || !scope || this.busy() || this.offline() || this.loading() || this.mutationUncertain()) return;
    if (recovery === 'use-existing' && issue?.code !== 'external-checkout') return;
    if (recovery === 'snapshot' && !issue?.canUseSnapshot) return;
    if (recovery === 'exceed-worktree-limit' && !issue?.canExceedWorktreeLimit) return;
    if (recovery === 'use-saved-ref' && !issue?.canUseSavedRef) return;
    if ((recovery === 'restore-branch' || recovery === 'new-workspace') && issue?.workspaceRecovery !== recovery) return;
    this.busy.set(true);
    const savedCommit = recovery === 'use-saved-ref' ? issue?.savedCommit : undefined;
    await this.mutate(scope, () => this.api.workspaceRetryTask(scope, task.id, recovery, savedCommit), row => this.outline.putTask(row));
    if (this.scopeId() === scope) this.busy.set(false);
  }
  async openSettings(adding = false): Promise<void> {
    const project = this.selectedProject(), scope = this.scopeId();
    if (!scope || !project || this.busy()) return;
    const detail = await this.read(scope, () => this.api.workspaceProject(scope, project.id));
    if (detail && this.activeProject() === String(project.id)) { this.detail.set(detail); this.settingsAdding.set(adding); this.dialog.set('settings'); this.dialogOpen.set(true); }
  }
  async updateProject(patch: { readonly name?: string; readonly agentInstructions?: string; readonly appearance?: ProjectAppearance }): Promise<void> {
    const project = this.detail()?.project, scope = this.scopeId();
    if (!scope || !project || this.busy()) return;
    this.busy.set(true);
    const appearance = patch.appearance;
    const result = await this.mutate(scope, () => this.api.workspaceUpdateProject(scope, {
      projectId: project.id,
      ...(patch.name ? { name: patch.name } : {}),
      ...(patch.agentInstructions !== undefined ? { agentInstructions: patch.agentInstructions } : {}),
      ...(appearance ? { appearance: {
        look: appearance.look, hue: appearance.hue ?? undefined, emoji: appearance.emoji, icon: appearance.icon,
        ...(appearance.image !== undefined ? { image: appearance.image } : {}),
      } } : {}),
    }));
    if (result) {
      this.detail.set(result);
      this.projectRecords.update(projects => projects.map(item => item.id === result.project.id ? result.project : item));
    }
    if (this.scopeId() === scope) this.busy.set(false);
  }
  async archiveProject(): Promise<void> {
    const project = this.selectedProject(), scope = this.scopeId();
    if (!project || !scope || this.busy()) return;
    this.busy.set(true);
    const result = await this.mutate(scope, () => this.api.workspaceArchiveProject(scope, project.id));
    if (result) { this.sessionArchiveUndo.set(null); this.archiveUndo.set({ scopeId: scope, project }); this.activeProject.set('all'); this.dialogOpen.set(false); await this.refresh(); }
    if (this.scopeId() === scope) this.busy.set(false);
  }
  async restoreArchivedProject(): Promise<void> {
    const undo = this.archiveUndo();
    if (!undo || !this.valid(undo.scopeId) || this.busy()) return;
    this.busy.set(true);
    const result = await this.mutate(undo.scopeId, () => this.api.workspaceRestoreProject(undo.scopeId, undo.project.id));
    if (result) { this.archiveUndo.set(null); await this.refresh(); await this.selectProject(String(undo.project.id)); }
    if (this.scopeId() === undo.scopeId) this.busy.set(false);
  }
  requestDeleteProject(): void { const project = this.selectedProject(); if (project && !this.busy()) { this.detail.set({ project, repositories: { items: [], nextCursor: null } }); this.dialog.set('delete'); this.dialogOpen.set(true); } }
  async deleteProject(): Promise<void> {
    const scope = this.scopeId(), project = this.draftProject();
    if (!scope || !project || this.busy()) return;
    this.busy.set(true);
    const result = await this.mutate(scope, () => this.api.workspaceDeleteProject(scope, project.id));
    if (result) { this.activeProject.set('all'); this.dialogOpen.set(false); await this.refresh(); }
    if (this.scopeId() === scope) this.busy.set(false);
  }
  async addRepository(path: string): Promise<void> {
    const scope = this.scopeId(), project = this.draftProject();
    if (!scope || !project || this.busy()) return;
    this.busy.set(true);
    const result = await this.mutate(scope, () => this.api.workspaceAddRepository(scope, { projectId: project.id, path }));
    if (result) this.detail.set(result);
    if (this.scopeId() === scope) this.busy.set(false);
  }
  async keepTaskOpen(): Promise<void> {
    const task = this.selectedTask(), scope = this.scopeId();
    if (!task?.temporary || !scope || this.busy() || this.offline()) return;
    this.busy.set(true);
    try {
      await this.mutate(scope, () => this.api.workspaceKeepTaskOpen(scope, task.id), row => this.outline.putTask(row));
    } finally {
      if (this.scopeId() === scope) this.busy.set(false);
    }
  }
  async closeTask(confirmStop = false, confirmedApps = 0): Promise<void> {
    const selected = this.selectedTask(), pending = selected ? null : this.pendingTask();
    const task = selected ?? (pending?.setupIssue?.closeFailed ? pending : null);
    const scope = this.scopeId(), selection = this.chosen();
    if (!task || !scope || this.busy()) return;
    this.busy.set(true);
    const result = await this.mutate(scope, () => this.api.workspaceFinishTask(scope, { taskId: task.id, confirmStop, ...(confirmedApps ? { confirmedApps } : {}) }));
    if (result) {
      this.sessionArchiveUndo.set(null);
      this.closeUndo.set({ scopeId: scope, task: result });
      if (this.chosen() === selection) this.chosen.set(null);
      this.outline.putTask(result);
      this.keepSelection();
    }
    if (this.scopeId() === scope) this.busy.set(false);
  }
  async undoClose(): Promise<void> {
    const undo = this.closeUndo();
    if (!undo || !this.valid(undo.scopeId) || this.busy()) return;
    this.busy.set(true);
    const result = await this.mutate(undo.scopeId, () => this.api.workspaceReopenTask(undo.scopeId, undo.task.id));
    if (result) { this.closeUndo.set(null); await this.showReopened(result.id); }
    if (this.scopeId() === undo.scopeId) this.busy.set(false);
  }
  async reopenTask(id: number): Promise<void> {
    const scope = this.scopeId(), choice = this.listChoice;
    if (!scope || this.busy() || !this.outline.task(id)) return;
    this.busy.set(true);
    const result = await this.mutate(scope, () => this.api.workspaceReopenTask(scope, id));
    if (result && choice === this.listChoice) await this.showReopened(id);
    if (this.scopeId() === scope) this.busy.set(false);
  }
  private async showReopened(taskId: number): Promise<void> {
    this.chosen.set(null); this.closed.set(false);
    await this.showTasks(this.near({ taskId, sessionId: null }));
  }

  /** The value, or null after saying why there is none. Nobody asked for a quiet read, so it says nothing. */
  private async read<T>(scope: string, operation: () => Promise<BackendResult<T> | null>, accept: () => boolean = () => true, quietly = false): Promise<T | null> {
    if (!this.valid(scope) || !accept()) return null;
    try {
      const result = await operation();
      if (!result || !this.valid(scope) || !accept()) return null;
      if (result.ok) return result.value;
      if (!quietly) this.error.set(result.error.message);
    } catch {
      if (!quietly && this.valid(scope) && accept()) this.error.set('The backend could not be reached. Refresh to reconnect.');
    }
    return null;
  }
  /** Change something. `show` puts the row that is answered where it belongs. */
  private async mutate<T>(scope: string, operation: () => Promise<BackendResult<T>>, show: (value: T) => void = () => undefined): Promise<T | null> {
    if (!this.valid(scope) || this.restoring()) { this.error.set(`This action needs ${this.machine()?.name ?? 'the machine'}. Nothing was sent. Try again once it is back.`); return null; }
    if (!this.opened || this.mutationUncertain()) return null;
    this.error.set(null);
    this.inFlightMutations++;
    try {
      const result = await this.outline.during(operation, show);
      if (!this.valid(scope)) return null;
      if (result.ok) return result.value;
      if (result.error.code === 'outcome-unknown' || result.error.code === 'transport' || result.error.code === 'timeout') {
        this.mutationUncertain.set(true); this.error.set('The change could not be confirmed. Refresh to check its outcome before trying again.');
      } else this.error.set(result.error.message);
    } catch { if (this.valid(scope)) { this.mutationUncertain.set(true); this.error.set('The change could not be confirmed. Refresh to check its outcome before trying again.'); } }
    finally { this.inFlightMutations--; }
    return null;
  }
  private valid(scope: string): boolean { return !this.disposed && this.scopeId() === scope && this.backend.state().scope?.id === scope; }
  private current(scope: string, revision: number): boolean { return this.valid(scope) && this.revision === revision; }
  private reset(scope: string | null): void {
    this.rememberedDesks.clear();
    this.deskQuestion.set(null);
    this.navigationEpoch.update(epoch => epoch + 1);
    this.revision++; this.listRevision++;
    this.follower.close();
    this.outline.clear(scope ?? '');
    this.scopeId.set(scope);
    this.suspended = false; this.opened = false; this.asOf.set(null); this.outageTasks = null;
    this.projectRecords.set([]); this.projectsCursor.set(null); this.projectPage.set(false); this.activity.set(quiet);
    this.activeProject.set('all'); this.closed.set(false); this.filter.set(null);
    this.chosen.set(null); this.pendingTaskId.set(null); this.localSessionId.set(null);
    this.nativeAgents.reset(); this.closeNativeAgent();
    this.sessionCreation.reset(); this.sessionRenderIds.set(new Map());
    this.appLink.set(null); this.terminalLink.set(null); this.restoreTerminal.set(false);
    // What was open is remembered per machine.
    this.resume.reset(); this.resumeLoaded = false; this.resumeContext = null; this.resumeNavigationCancelled = false; this.restoring.set(scope !== null);
    this.workspacePanelOpen.set(false); this.openPanelTaskIds.set(new Set());
    this.workspacePanel.set('changes'); this.taskPanels.set(new Map()); this.wideReview.set(false);
    this.sessionDisclosures.set(new Map()); this.collapsedTaskIds.set(new Set()); this.projectSessions.set([]);
    // Dialogs, notices and what waits.
    this.projectCompletion = null; this.projectCreated.set(null); this.dialogFrom.set(null); this.dialogOpen.set(false); this.detail.set(null);
    this.uncertainTaskRequest = null; this.editingWaitingTask = null; this.editingTask.set(null);
    this.sessionArchiveUndo.set(null); this.closeUndo.set(null); this.archiveUndo.set(null);
    this.mutationUncertain.set(false);
    this.outbox?.connect(null); this.taskOutbox.connect(null); this.sessionOutbox.connect(null);
    this.stopBranchSearch(); this.branches.set(new Map()); this.baseBranches.set(new Map()); this.defaultBranches.set(new Map());
    this.busy.set(false); this.error.set(null); this.loading.set(false);
  }
}

function branchView(branch: WorkspaceBranch): BranchInfo {
  return {
    name: branch.name,
    isDefault: branch.isDefault,
    ...(branch.ref ? { ref: branch.ref, remote: branch.ref.startsWith('refs/remotes/') } : {}),
    ...(branch.remoteBranch ? { remoteBranch: branch.remoteBranch } : {}),
    ...(branch.heldTaskName ? { task: branch.heldTaskName } : {}),
  };
}
function defaultBranchRef(branches: readonly WorkspaceBranch[]): string | undefined {
  const preferred = branches.find(branch => branch.isDefault);
  return preferred?.ref ?? branches[0]?.defaultBase ?? preferred?.name;
}
