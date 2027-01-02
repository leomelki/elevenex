import type { TaskArtefactAddress, TaskArtefactPage, TaskArtefactView } from './task-artefacts';
export * from './task-artefacts';
import type { TaskAppAction, TaskAppPrinted, TaskAppRun, TaskAppSaid, TaskAppView, TaskAppWindowContext } from './task-apps';
export * from './task-apps';
export { isTaskAppId, taskAppPrinted, taskAppRun, taskAppRuns, taskAppShown } from './task-app-values';
import type { CodeTarget, CodeAction, CodePresentation, CodeSurfaceState, CodeOpenFile, CodeWindowContext } from './code-workspace';
export type * from './code-workspace';
export { CODE_EDITOR_MAX_FILE_BYTES } from './code-workspace';
import type { TaskBrowserPlacement, TaskBrowserWindowInfo, TaskBrowserWindowContext, TaskBrowserState, TaskBrowserCommand, TaskBrowserLayout, TaskBrowserSurface, TaskBrowserFrame, TaskBrowserStreamInput } from './task-browser';
import type { TaskBrowserPreview } from './task-browser';
import type { WorkspaceTaskMatch, WorkspaceTaskSearch } from './workspace';
export type * from './task-browser';
export type * from './browser-webauthn';
export { browserCursors } from './task-browser';
import type { TaskTerminal, TaskTerminalAction, TaskTerminalCreate, TaskTerminalList, TaskTerminalMessage, TaskTerminalPreferences, TaskTerminalProgram, TaskTerminalShown, TaskTerminalTarget, TaskTerminalView } from './task-terminal';
export * from './task-terminal';
export { taskTerminal, taskTerminalFrame, taskTerminalList, taskTerminalService, taskTerminalSize } from './task-terminal-values';
import type { WaitingWriting, WaitingWritingSnapshot } from './waiting-writing';
export * from './waiting-writing';
import type { StartWriting, StartWritingSnapshot } from './start-writing';
export type * from './start-writing';
import type { SessionChatAgentRead, SessionChatAgentPage, SessionChatMediaRead, SessionChatMedia, SessionChatChangesRead, SessionChatChangesPage, SessionChatCatalogRead, SessionChatCatalog, SessionChatCommandReply, SessionChatDelivery, SessionChatDeliveryRead, SessionChatRead, SessionChatPage, SessionChatCommand, SessionChatContentRead, SessionChatContent, SessionChatPromptEditRead, SessionChatPromptEdit } from './session-chat';
import type { SessionChatTurnWorkReply, SessionChatTurnWorkRead, SessionChatToolDetailsReply, SessionChatToolDetailsRead } from './session-chat';
import type { SessionChatStreamEvent, SessionChatWatch } from './session-chat';
export type * from './session-chat';
import type { SessionChatSlashRead, SessionChatSlashReply } from './session-chat-slash';
export * from './session-chat-slash';
export * from './session-chat-cache';
export * from './session-chat-cache-encoding';
export { isSessionChatDeliveryId, SESSION_CHAT_INBOUND_DELIVERIES, SESSION_CHAT_NOTICE_KINDS } from './session-chat';
export { sessionChatToolCategory, sessionChatToolStatus, SESSION_CHAT_TOOL_CATEGORIES, SESSION_CHAT_TURN_FILES_LIMIT, SESSION_CHAT_TURN_REPLY_LIMIT } from './session-chat';
export { SESSION_CHAT_TOOL_LABEL_LIMIT, SESSION_CHAT_TOOL_META_LIMIT } from './session-chat';
export { SESSION_CHAT_FULL_TIMELINE_BYTES, SESSION_CHAT_FULL_TIMELINE_SLOTS } from './session-chat';
export { SESSION_CHAT_STREAM_FRAME_BYTES, SESSION_CHAT_OPENING_RECORDS, SESSION_CHAT_OPENING_TURNS, SESSION_CHAT_OPENING_BYTES } from './session-chat';
export { SESSION_CHAT_PROMPT_LIMIT } from './session-chat';
export type { SessionChatPromptEdit, SessionChatPromptEditRead } from './session-chat';
export { sessionChatToolHeading } from './session-chat-tool-heading';
import type { SessionChatDraftEdit, SessionChatDraftSnapshot, SessionChatDraftTarget } from './session-chat-draft';
export type * from './session-chat-draft';
export { SESSION_CHAT_RETAINED_SEND_LIMIT } from './session-chat-draft';
import type { ChatAttachmentUpload, ChatAttachmentReceipt } from './chat-attachments';
export type * from './chat-attachments';
import type { TaskReviewRead, TaskReviewPage, TaskReviewFileRead, TaskReviewFilePage, TaskReviewWindowContext } from './task-review';
export type * from './task-review';
export { isTaskReviewComparison, isTaskReviewPath, TASK_REVIEW_CONTEXT_LINES } from './task-review';
import type { WorkspaceCommitPreview, WorkspaceCommitQuery } from './workspace-commit';
import type { WorkspaceWatch, WorkspaceWatchEvent, WorkspaceMoveSession, WorkspaceArchiveSession, WorkspaceDeleteSession, WorkspaceRestoreSession, WorkspaceClosePreview, WorkspaceGitSummary, WorkspaceGitAction, WorkspaceAddRepository, WorkspaceBranch, WorkspaceBranchQuery, WorkspaceCreateProject, WorkspaceCreateSession, WorkspaceCreateTask, WorkspaceFinishTask, WorkspaceFolder, WorkspaceFolderQuery, WorkspacePage, WorkspaceProjectPage, WorkspaceProjectQuery, WorkspaceProjectDetail, WorkspaceRenameTask, WorkspaceSession, WorkspaceSessionQuery, WorkspaceSetStage, WorkspaceTask, WorkspaceTaskPage, WorkspaceTaskRecovery, WorkspaceTaskQuery, WorkspaceUpdateProject } from './workspace';
export type * from './workspace';
export { isWorkspacePriorityStatus, WORKSPACE_BRANCH_NAME_LIMIT, WORKSPACE_BRANCH_REF_LIMIT } from './workspace';
export * from './workspace-project-image';
/** Serializable contracts only. Node and Electron APIs never enter the renderer. */
import type { EnvironmentContext, EnvironmentSelection, EnvironmentSnapshot, RemoteDiagnostic, RemoteForwardInput, RemoteHost, RemoteHostInput } from './remote';
import type { BackendClientState, BackendInfo, BackendResult } from './backend-client';
import type { MachineState, MachineEditInput, MachineRemoval, SshHostSuggestion } from './machines';
export type * from './remote';
export { workspaceNavigationLimits } from './remote';
export type * from './backend-client';
export type * from './machines';
export type Theme = 'light' | 'dark';
export type DesktopPlatform = 'darwin' | 'win32' | 'linux';

export type DesktopInstaller = 'nsis' | 'mac' | 'deb' | 'appimage';
export type DesktopUpdateAction = 'check' | 'download' | 'cancel' | 'install' | 'changes' | 'release';
export interface DesktopUpdate {
  readonly revision: number;
  readonly phase: 'disabled' | 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing';
  readonly build: number;
  readonly channel: string;
  readonly installer: DesktopInstaller | null;
  readonly automatic: boolean;
  readonly checkedAt: number | null;
  readonly nextBuild: number | null;
  readonly received: number;
  readonly total: number | null;
  readonly error: string | null;
}

/** A snapshot is always available; URLs are usable only while phase is ready. */
export type BackendStatus =
  | { readonly phase: 'idle' | 'starting' | 'stopping' | 'stopped'; readonly version: string | null }
  | { readonly phase: 'ready'; readonly version: string; readonly url: string }
  | { readonly phase: 'failed'; readonly version: string | null; readonly message: string };

export interface GitStatus {
  readonly path: string;
  readonly branch: string;
  readonly staged: readonly string[];
  readonly modified: readonly string[];
  readonly untracked: readonly string[];
  readonly mock: true;
}

export interface InvokeContracts {
  'task-artefact:list': { args: [scopeId: string, taskId: number, after?: number]; result: BackendResult<TaskArtefactPage> };
  'task-artefact:versions': { args: [scopeId: string, taskId: number, id: string, after?: number]; result: BackendResult<TaskArtefactPage> };
  'task-artefact:open': { args: [scopeId: string, address: TaskArtefactAddress, requestId: string]; result: BackendResult<TaskArtefactView> };
  'task-artefact:release': { args: [scopeId: string, requestId: string]; result: void };
  'task-app:list': { args: [scopeId: string, taskId: number]; result: BackendResult<readonly TaskAppRun[]> };
  'task-app:output': { args: [scopeId: string, taskId: number, runId: string, after: number | null]; result: BackendResult<TaskAppPrinted> };
  /** `again` returns the new run. */
  'task-app:act': { args: [scopeId: string, taskId: number, runId: string, action: TaskAppAction]; result: BackendResult<TaskAppRun | null> };
  'task-app:pop-out': { args: [scopeId: string, taskId: number, runId: string]; result: void };
  'task-app:window': { args: []; result: TaskAppWindowContext | null };
  'task-terminal:preferences': { args: [scopeId: string]; result: BackendResult<TaskTerminalPreferences> };
  'task-terminal:save-preferences': { args: [scopeId: string, value: TaskTerminalPreferences]; result: BackendResult<{ readonly accepted: true }> };
  'task-terminal:context': { args: [scopeId: string, input: TaskTerminalProgram]; result: BackendResult<string> };
  'code:window-context': { args: []; result: CodeWindowContext | null };
  'code:open': { args: [target: CodeTarget]; result: BackendResult<CodeSurfaceState> };
  'code:present': { args: [target: CodeTarget, presentation: CodePresentation]; result: void };
  'code:open-file': { args: [target: CodeTarget, file: CodeOpenFile]; result: BackendResult<{ readonly accepted: true }> };
  'code:recover': { args: [target: CodeTarget]; result: BackendResult<CodeSurfaceState> };
  'code:detach': { args: [target: CodeTarget]; result: void };
  'code:action': { args: [target: CodeTarget, action: CodeAction]; result: void };
  'code:focus': { args: [target: CodeTarget, frameAlreadyFocused?: true]; result: void };
  'code:release': { args: [target: CodeTarget]; result: void };
  'task-terminal:open-port': { args: [scopeId: string, input: TaskTerminalTarget & { readonly port: number }]; result: BackendResult<{ readonly url: string }> };
  'task-terminal:copy-port': { args: [scopeId: string, input: TaskTerminalTarget & { readonly port: number }]; result: BackendResult<{ readonly url: string }> };
  'task-terminal:list': { args: [scopeId: string, taskId: number]; result: BackendResult<TaskTerminalList> };
  'task-terminal:create': { args: [scopeId: string, input: TaskTerminalCreate]; result: BackendResult<TaskTerminal> };
  'task-terminal:action': { args: [scopeId: string, input: TaskTerminalAction]; result: BackendResult<{ readonly accepted: true }> };
  'task-terminal:close': { args: [scopeId: string, input: TaskTerminalTarget]; result: BackendResult<{ readonly accepted: true }> };

  'task-browser:detach': { args: [scopeId: string, taskId: number, tabId: string, context: TaskBrowserWindowContext]; result: void };
  'task-browser:return': { args: [scopeId: string, taskId: number, tabId: string, returnId?: string]; result: void };
  'task-browser:window': { args: []; result: TaskBrowserWindowInfo | null };
  'task-browser:window-action': { args: [action: 'return' | 'reveal']; result: void };
  'task-browser:attach': { args: [scopeId: string, taskId: number, tabId: string, contentsId: number]; result: void };
  'task-browser:surfaces': { args: []; result: readonly TaskBrowserSurface[] };
  'task-browser:presentation': { args: [scopeId: string, taskId: number, tabId: string, presentation: 'embedded' | 'stream']; result: void };
  'task-browser:frame-ack': { args: [scopeId: string, taskId: number, tabId: string, streamId: string, sequence: number, decoded?: boolean]; result: void };
  'task-browser:input': { args: [scopeId: string, taskId: number, tabId: string, generation: number, input: TaskBrowserStreamInput]; result: number };
  'task-browser:configure': { args: [scopeId: string, taskId: number, placement: TaskBrowserPlacement]; result: BackendResult<TaskBrowserState> };
  'task-browser:read': { args: [scopeId: string, taskId: number]; result: BackendResult<TaskBrowserState> };
  'task-browser:preview': { args: [scopeId: string, taskId: number]; result: BackendResult<TaskBrowserPreview> };
  'task-browser:command': { args: [scopeId: string, taskId: number, input: TaskBrowserCommand]; result: BackendResult<TaskBrowserState> };
  'task-browser:layout': { args: [scopeId: string, taskId: number, input: TaskBrowserLayout]; result: void };
  'task-browser:hide': { args: [scopeId: string, taskId: number]; result: void };
  'task-browser:deactivate': { args: [scopeId: string, taskId: number]; result: void };
  'task-review:open-window': { args: [scopeId: string, context: TaskReviewWindowContext]; result: void };
  'task-review:window': { args: [scopeId: string]; result: TaskReviewWindowContext | null };
  'session-chat:draft-read': { args: [expected: EnvironmentSelection, target: SessionChatDraftTarget]; result: SessionChatDraftSnapshot };
  'session-chat:draft-save': { args: [expected: EnvironmentSelection, identity: string, edit: SessionChatDraftEdit]; result: void };
  'machines:state': { args: []; result: MachineState };
  'machines:connect': { args: [action: import('./machines').ConnectAction]; result: MachineState };
  'machines:opened': { args: [selection: EnvironmentSelection]; result: MachineState };
  'machines:new-window': { args: [selection: EnvironmentSelection | null]; result: void };
  'machines:ssh-hosts': { args: [query: string]; result: readonly SshHostSuggestion[] };
  'machines:edit': { args: [selection: EnvironmentSelection, input: MachineEditInput]; result: MachineState };
  'machines:disconnect': { args: [hostId: string]; result: MachineState };
  'machines:remove': { args: [hostId: string, confirmWindows: boolean]; result: MachineRemoval };
  'machines:undo-remove': { args: [token: string]; result: MachineState };
  'machines:dismiss-removal': { args: [token: string]; result: void };
  'app:version': { args: []; result: string };
  'update:state': { args: []; result: DesktopUpdate };
  'update:action': { args: [action: DesktopUpdateAction]; result: void };
  'update:automatic': { args: [enabled: boolean]; result: void };
  'window:hidden': { args: []; result: boolean };
  /** Write plain text (at most 16 MiB UTF-8) to the local system clipboard. */
  'clipboard:write-text': { args: [text: string]; result: void };
  'git:status': { args: [path: string]; result: GitStatus };
  'backend:status': { args: []; result: BackendStatus };
  'backend:retry': { args: []; result: BackendStatus };
  'backend:restart': { args: []; result: BackendStatus };
  'backend-client:state': { args: []; result: BackendClientState };
  'workspace:waiting-read': { args: [expected: EnvironmentSelection]; result: WaitingWritingSnapshot };
  'workspace:waiting-save': { args: [expected: EnvironmentSelection, identity: string, input: WaitingWriting]; result: void };
  /** The first message of new work and its draft, for one machine. Reading takes over what no open window has. */
  'start:writing-read': { args: [machine: EnvironmentSelection]; result: StartWritingSnapshot };
  'start:writing-save': { args: [machine: EnvironmentSelection, identity: string, input: StartWriting]; result: void };
  'remote:hosts': { args: []; result: readonly RemoteHost[] };
  'remote:choose-file': { args: [kind: 'identity' | 'config']; result: string | null };
  'remote:save-host': { args: [host: RemoteHostInput, id: string | null]; result: RemoteHost };
  'remote:remove-host': { args: [id: string]; result: void };
  'environment:status': { args: []; result: EnvironmentSnapshot };
  'environment:backend-status': { args: []; result: BackendStatus };
  'environment:select': { args: [selection: EnvironmentSelection]; result: EnvironmentSnapshot };
  'environment:context': { args: [context: EnvironmentContext, expectedEnvironment: EnvironmentSelection]; result: EnvironmentSnapshot };
  'remote:retry': { args: []; result: EnvironmentSnapshot };
  'remote:force-update': { args: [hostId: string]; result: void };
  /** Restarts a background Windows runtime in the signed-in desktop session, interrupting its work. */
  'remote:use-desktop-session': { args: [hostId: string]; result: 'switching' | 'signed-out' };
  'remote:pause': { args: []; result: EnvironmentSnapshot };
  'remote:disconnect': { args: []; result: EnvironmentSnapshot };
  'remote:answer': { args: [challengeId: string, answer: string | null]; result: void };
  'remote:add-forward': { args: [forward: RemoteForwardInput]; result: EnvironmentSnapshot };
  'remote:retry-forward': { args: [id: string]; result: EnvironmentSnapshot };
  'remote:remove-forward': { args: [id: string]; result: EnvironmentSnapshot };
  'remote:diagnostics': { args: []; result: readonly RemoteDiagnostic[] };
  /** macOS only: opens the fixed Local Network privacy pane in System Settings. */
  'remote:open-local-network-settings': { args: []; result: void };
}

export interface EventContracts {
  'code:exit-requested': CodeTarget;
  'code:changed': { readonly target: CodeTarget; readonly state: CodeSurfaceState };
  'task-browser:window-changed': TaskBrowserWindowInfo;
  'task-browser:reveal-task': { readonly scopeId: string; readonly taskId: number; readonly handoff?: { readonly tabId: string; readonly returnId: string } };
  'task-browser:changed': TaskBrowserState;
  'task-browser:surfaces-changed': readonly TaskBrowserSurface[];
  'task-browser:frame': TaskBrowserFrame;
  'machines:changed': MachineState;
  'theme:changed': Theme;
  'update:changed': DesktopUpdate;
  'window:title-bar-pressed': void;
  'window:hidden-changed': boolean;
  'backend:changed': BackendStatus;
  'backend-client:changed': BackendClientState;
  'environment:changed': EnvironmentSnapshot;
}

/** Channels with a port of their own: opened by a window, ended by either side. */
export interface PortContracts {
  /** Down: the engine's frames as bytes, and `null` when the connection was lost. */
  'task-terminal:view': { args: [scopeId: string, shown: TaskTerminalShown]; up: TaskTerminalMessage; down: Uint8Array | null };
  /** Down: pictures as bytes, words as text, and `null` when the app has ended or the connection was lost. */
  'task-app:view': { args: [scopeId: string, taskId: number, runId: string]; up: TaskAppSaid; down: Uint8Array | string | null };
}

export type Invoke = <C extends keyof InvokeContracts>(
  channel: C,
  ...args: InvokeContracts[C]['args']
) => Promise<InvokeContracts[C]['result']>;

export type Subscribe = <C extends keyof EventContracts>(
  channel: C,
  listener: (value: EventContracts[C]) => void,
) => () => void;

/** The entire public preload API; raw IPC and Electron events stay private. */
export interface ElevenexBridge {
  taskAppList(scopeId: string, taskId: number): Promise<BackendResult<readonly TaskAppRun[]>>;
  /** What an app printed after `after`, or the end of it. */
  taskAppOutput(scopeId: string, taskId: number, runId: string, after: number | null): Promise<BackendResult<TaskAppPrinted>>;
  taskAppAct(scopeId: string, taskId: number, runId: string, action: TaskAppAction): Promise<BackendResult<TaskAppRun | null>>;
  /** Show an app. `receive` gets what is to be read with `taskAppShown`, and `null` at the end. */
  taskAppView(scopeId: string, taskId: number, runId: string, receive: (shown: Uint8Array | string | null) => void): TaskAppView;
  taskAppPopOut(scopeId: string, taskId: number, runId: string): Promise<void>;
  taskAppWindowContext(): Promise<TaskAppWindowContext | null>;
  taskTerminalPreferences(scopeId: string): Promise<BackendResult<TaskTerminalPreferences>>;
  taskTerminalSavePreferences(scopeId: string, value: TaskTerminalPreferences): Promise<BackendResult<{ readonly accepted: true }>>;
  /** Show a terminal. `receive` gets the engine's frames, to be read with `taskTerminalFrame`,
   * and at the end `null` if the connection was lost. */
  taskTerminalView(scopeId: string, shown: TaskTerminalShown, receive: (frame: Uint8Array | null) => void): TaskTerminalView;
  /** The last lines, to be quoted in a message to an agent. */
  taskTerminalContext(scopeId: string, input: TaskTerminalProgram): Promise<BackendResult<string>>;
  onCodeExitRequested(listener: (target: CodeTarget) => void): () => void;
  onCodeChanged(listener: (event: { readonly target: CodeTarget; readonly state: CodeSurfaceState }) => void): () => void;
  codeWindowContext(): Promise<CodeWindowContext | null>;
  codeOpen(target: CodeTarget): Promise<BackendResult<CodeSurfaceState>>;
  codePresent(target: CodeTarget, presentation: CodePresentation): Promise<void>;
  codeOpenFile(target: CodeTarget, file: CodeOpenFile): Promise<BackendResult<{ readonly accepted: true }>>;
  codeRecover(target: CodeTarget): Promise<BackendResult<CodeSurfaceState>>;
  codeDetach(target: CodeTarget): Promise<void>;
  codeAction(target: CodeTarget, action: CodeAction): Promise<void>;
  codeFocus(target: CodeTarget, frameAlreadyFocused?: true): Promise<void>;
  codeRelease(target: CodeTarget): Promise<void>;
  taskTerminalOpenPort(scopeId: string, input: TaskTerminalTarget & { readonly port: number }): Promise<BackendResult<{ readonly url: string }>>;
  taskTerminalCopyPort(scopeId: string, input: TaskTerminalTarget & { readonly port: number }): Promise<BackendResult<{ readonly url: string }>>;
  taskTerminalList(scopeId: string, taskId: number): Promise<BackendResult<TaskTerminalList>>;
  taskTerminalCreate(scopeId: string, input: TaskTerminalCreate): Promise<BackendResult<TaskTerminal>>;
  taskTerminalAction(scopeId: string, input: TaskTerminalAction): Promise<BackendResult<{ readonly accepted: true }>>;
  taskTerminalClose(scopeId: string, input: TaskTerminalTarget): Promise<BackendResult<{ readonly accepted: true }>>;

  taskBrowserDetach?(scopeId: string, taskId: number, tabId: string, context: TaskBrowserWindowContext): Promise<void>;
  taskBrowserReturn?(scopeId: string, taskId: number, tabId: string, returnId?: string): Promise<void>;
  taskBrowserWindow?(): Promise<TaskBrowserWindowInfo | null>;
  taskBrowserWindowAction?(action: 'return' | 'reveal'): Promise<void>;
  onTaskBrowserWindowChanged?(listener: (info: TaskBrowserWindowInfo) => void): () => void;
  onTaskBrowserRevealTask?(listener: (target: EventContracts['task-browser:reveal-task']) => void): () => void;
  taskBrowserAttach?(scopeId: string, taskId: number, tabId: string, contentsId: number): Promise<void>;
  taskBrowserSurfaces?(): Promise<readonly TaskBrowserSurface[]>;
  taskBrowserPresentation?(scopeId: string, taskId: number, tabId: string, presentation: 'embedded' | 'stream'): Promise<void>;
  taskBrowserFrameAck?(scopeId: string, taskId: number, tabId: string, streamId: string, sequence: number, decoded?: boolean): Promise<void>;
  taskBrowserInput?(scopeId: string, taskId: number, tabId: string, generation: number, input: TaskBrowserStreamInput): Promise<number>;
  onTaskBrowserSurfacesChanged?(listener: (surfaces: readonly TaskBrowserSurface[]) => void): () => void;
  onTaskBrowserFrame?(listener: (frame: TaskBrowserFrame) => void): () => void;
  taskBrowserConfigure?(scopeId: string, taskId: number, placement: TaskBrowserPlacement): Promise<BackendResult<TaskBrowserState>>;
  taskBrowserRead(scopeId: string, taskId: number): Promise<BackendResult<TaskBrowserState>>;
  taskBrowserPreview?(scopeId: string, taskId: number): Promise<BackendResult<TaskBrowserPreview>>;
  taskBrowserCommand(scopeId: string, taskId: number, input: TaskBrowserCommand): Promise<BackendResult<TaskBrowserState>>;
  taskBrowserLayout(scopeId: string, taskId: number, input: TaskBrowserLayout): Promise<void>;
  taskBrowserHide(scopeId: string, taskId: number): Promise<void>;
  taskBrowserDeactivate(scopeId: string, taskId: number): Promise<void>;
  onTaskBrowserChanged(listener: (state: TaskBrowserState) => void): () => void;
  taskReviewOpenWindow?(scopeId: string, context: TaskReviewWindowContext): Promise<void>;
  taskReviewWindow?(scopeId: string): Promise<TaskReviewWindowContext | null>;
  sessionChatDraftRead(expected: EnvironmentSelection, target: SessionChatDraftTarget): Promise<SessionChatDraftSnapshot>;
  sessionChatDraftSave(expected: EnvironmentSelection, identity: string, edit: SessionChatDraftEdit): Promise<void>;
  readonly platform: DesktopPlatform;
  machineState(): Promise<MachineState>;
  connectAction(...args: InvokeContracts['machines:connect']['args']): Promise<MachineState>;
  editMachine(selection: EnvironmentSelection, input: MachineEditInput): Promise<MachineState>;
  disconnectMachine(hostId: string): Promise<MachineState>;
  removeMachine(hostId: string, confirmWindows: boolean): Promise<MachineRemoval>;
  undoRemoveMachine(token: string): Promise<MachineState>;
  dismissMachineRemoval(token: string): Promise<void>;
  markMachineOpened(selection: EnvironmentSelection): Promise<MachineState>;
  openMachineWindow(selection: EnvironmentSelection | null): Promise<void>;
  sshHostSuggestions(query: string): Promise<readonly SshHostSuggestion[]>;
  onMachineStateChanged(listener: (state: MachineState) => void): () => void;
  appVersion(): Promise<InvokeContracts['app:version']['result']>;
  desktopUpdate(): Promise<DesktopUpdate>;
  desktopUpdateAction(action: DesktopUpdateAction): Promise<void>;
  setAutomaticUpdateChecks(enabled: boolean): Promise<void>;
  onDesktopUpdate(listener: (state: DesktopUpdate) => void): () => void;
  windowHidden(): Promise<boolean>;
  onWindowHiddenChanged(listener: (hidden: boolean) => void): () => void;
  writeClipboardText(...args: InvokeContracts['clipboard:write-text']['args']): Promise<InvokeContracts['clipboard:write-text']['result']>;
  gitStatus(...args: InvokeContracts['git:status']['args']): Promise<InvokeContracts['git:status']['result']>;
  onThemeChanged(listener: (theme: EventContracts['theme:changed']) => void): () => void;
  onTitleBarPressed(listener: () => void): () => void;
  backendStatus(): Promise<BackendStatus>;
  retryBackend(): Promise<BackendStatus>;
  restartBackend(): Promise<BackendStatus>;
  onBackendChanged(listener: (status: BackendStatus) => void): () => void;
  backendClientState(): Promise<BackendClientState>;
  workspaceWaitingRead(expected: EnvironmentSelection): Promise<WaitingWritingSnapshot>;
  workspaceWaitingSave(expected: EnvironmentSelection, identity: string, input: WaitingWriting): Promise<void>;
  startWritingRead(machine: EnvironmentSelection): Promise<StartWritingSnapshot>;
  startWritingSave(machine: EnvironmentSelection, identity: string, input: StartWriting): Promise<void>;
  taskArtefactList(scopeId: string, taskId: number, after?: number): Promise<BackendResult<TaskArtefactPage>>;
  taskArtefactVersions(scopeId: string, taskId: number, id: string, after?: number): Promise<BackendResult<TaskArtefactPage>>;
  taskArtefactOpen(scopeId: string, address: TaskArtefactAddress, requestId: string): Promise<BackendResult<TaskArtefactView>>;
  taskArtefactRelease(scopeId: string, requestId: string): Promise<void>;
  onBackendClientChanged(listener: (state: BackendClientState) => void): () => void;
  remoteHosts(): Promise<readonly RemoteHost[]>;
  chooseRemoteSshFile(kind: 'identity' | 'config'): Promise<string | null>;
  saveRemoteHost(...args: InvokeContracts['remote:save-host']['args']): Promise<RemoteHost>;
  removeRemoteHost(id: string): Promise<void>;
  environmentStatus(): Promise<EnvironmentSnapshot>;
  environmentBackendStatus(): Promise<BackendStatus>;
  selectEnvironment(selection: EnvironmentSelection): Promise<EnvironmentSnapshot>;
  saveEnvironmentContext(context: EnvironmentContext, expectedEnvironment: EnvironmentSelection): Promise<EnvironmentSnapshot>;
  retryRemote(): Promise<EnvironmentSnapshot>;
  forceRemoteUpdate(hostId: string): Promise<void>;
  useRemoteDesktopSession(hostId: string): Promise<'switching' | 'signed-out'>;
  pauseRemoteRecovery(): Promise<EnvironmentSnapshot>;
  disconnectRemote(): Promise<EnvironmentSnapshot>;
  answerRemoteChallenge(id: string, answer: string | null): Promise<void>;
  addRemoteForward(forward: RemoteForwardInput): Promise<EnvironmentSnapshot>;
  retryRemoteForward(id: string): Promise<EnvironmentSnapshot>;
  removeRemoteForward(id: string): Promise<EnvironmentSnapshot>;
  remoteDiagnostics(): Promise<readonly RemoteDiagnostic[]>;
  openLocalNetworkSettings(): Promise<void>;
  onEnvironmentChanged(listener: (status: EnvironmentSnapshot) => void): () => void;
}

export type { BrowserCodeCommand, BrowserCodeResult, BrowserCodeImage } from './browser-code.js';
export type { BrowserHumanCommand, BrowserHumanRequest, BrowserHumanElement } from './browser-human.js';
export * from './browser-element-reference.js';
export * from './browser-presentation.js';
export * from "./session-agents";

export * from './leads';
import type { LeadsApi } from './leads';
import type { StartOptions, StartOptionsQuery, StartReceipt, StartRequest } from './start';
export type * from './start';

export interface WorkspaceApi extends LeadsApi {
  workspaceStartOptions(scopeId: string, query: StartOptionsQuery): Promise<BackendResult<StartOptions>>;
  /** If the reply is lost, ask again only with the same request: its ID returns the same receipt. */
  workspaceStart(scopeId: string, request: StartRequest): Promise<BackendResult<StartReceipt>>;
  workspaceClosePreview(scopeId: string, taskId: number): Promise<BackendResult<WorkspaceClosePreview>>;
  workspaceCommitPreview(scopeId: string, query: WorkspaceCommitQuery): Promise<BackendResult<WorkspaceCommitPreview>>;
  workspaceGit(scopeId: string, taskId: number): Promise<BackendResult<WorkspaceGitSummary>>;
  workspaceGitAction(scopeId: string, input: WorkspaceGitAction): Promise<BackendResult<WorkspaceGitSummary>>;
  workspaceRestoreProject(scopeId: string, projectId: number): Promise<BackendResult<{ readonly accepted: true }>>;
  workspaceDeleteProject(scopeId: string, projectId: number): Promise<BackendResult<{ readonly accepted: true }>>;
  /** Changes in the order they happened, until it is closed. Reconnects and goes on by itself. */
  workspaceEvents(scopeId: string, watch: WorkspaceWatch, receive: (event: WorkspaceWatchEvent) => void): { close(): void };
  workspaceProjects(scopeId: string, input: WorkspaceProjectQuery): Promise<BackendResult<WorkspaceProjectPage>>;
  workspaceProjectNameAvailability(scopeId: string, name: string): Promise<BackendResult<{ readonly available: boolean }>>;
  workspaceProject(scopeId: string, input: number): Promise<BackendResult<WorkspaceProjectDetail>>;
  workspaceTasks(scopeId: string, input: WorkspaceTaskQuery): Promise<BackendResult<WorkspaceTaskPage>>;
  workspaceSearchTasks(scopeId: string, input: WorkspaceTaskSearch): Promise<BackendResult<readonly WorkspaceTaskMatch[]>>;
  workspaceTaskRequest(scopeId: string, input: { readonly repoId: number; readonly requestId: string }): Promise<BackendResult<{ readonly task: WorkspaceTask | null }>>;
  workspaceTask(scopeId: string, input: number): Promise<BackendResult<WorkspaceTask>>;
  workspaceSessions(scopeId: string, input: WorkspaceSessionQuery): Promise<BackendResult<WorkspacePage<WorkspaceSession>>>;
  workspaceCreateProject(scopeId: string, input: WorkspaceCreateProject): Promise<BackendResult<WorkspaceProjectDetail>>;
  workspaceCreateTask(scopeId: string, input: WorkspaceCreateTask): Promise<BackendResult<WorkspaceTask>>;
  workspaceDeleteSession(scopeId: string, input: WorkspaceDeleteSession): Promise<BackendResult<{ readonly accepted: true }>>;
  workspaceArchiveSession(scopeId: string, input: WorkspaceArchiveSession): Promise<BackendResult<{ readonly accepted: true }>>;
  workspaceMoveSession(scopeId: string, input: WorkspaceMoveSession): Promise<BackendResult<WorkspaceSession>>;
  workspaceRestoreSession(scopeId: string, input: WorkspaceRestoreSession): Promise<BackendResult<WorkspaceSession>>;
  workspaceCreateSession(scopeId: string, input: WorkspaceCreateSession): Promise<BackendResult<WorkspaceSession>>;
  workspaceRenameTask(scopeId: string, input: WorkspaceRenameTask): Promise<BackendResult<WorkspaceTask>>;
  workspaceKeepTaskOpen(scopeId: string, taskId: number): Promise<BackendResult<WorkspaceTask>>;
  workspaceFinishTask(scopeId: string, input: WorkspaceFinishTask): Promise<BackendResult<WorkspaceTask>>;
  workspaceRetryTask(scopeId: string, taskId: number, recovery?: WorkspaceTaskRecovery, savedCommit?: string): Promise<BackendResult<WorkspaceTask>>;
  workspaceReopenTask(scopeId: string, input: number): Promise<BackendResult<WorkspaceTask>>;
  workspaceUpdateProject(scopeId: string, input: WorkspaceUpdateProject): Promise<BackendResult<WorkspaceProjectDetail>>;
  workspaceArchiveProject(scopeId: string, input: number): Promise<BackendResult<{ readonly accepted: true }>>;
  workspaceSetStage(scopeId: string, input: WorkspaceSetStage): Promise<BackendResult<WorkspaceTask>>;
  workspaceBranches(scopeId: string, input: WorkspaceBranchQuery): Promise<BackendResult<readonly WorkspaceBranch[]>>;
  workspaceAddRepository(scopeId: string, input: WorkspaceAddRepository): Promise<BackendResult<WorkspaceProjectDetail>>;
  workspaceFolders(scopeId: string, input: WorkspaceFolderQuery): Promise<BackendResult<readonly WorkspaceFolder[]>>;
}

export interface SessionChatApi {
  sessionChatUpload(scopeId: string, input: ChatAttachmentUpload): Promise<BackendResult<ChatAttachmentReceipt>>;
  sessionChatCatalog(scopeId: string, input: SessionChatCatalogRead): Promise<BackendResult<SessionChatCatalog>>;
  sessionChatSlash(scopeId: string, input: SessionChatSlashRead): Promise<BackendResult<SessionChatSlashReply>>;
  sessionChatChanges(scopeId: string, input: SessionChatChangesRead): Promise<BackendResult<SessionChatChangesPage>>;
  sessionChatRead(scopeId: string, input: SessionChatRead): Promise<BackendResult<SessionChatPage>>;
  sessionChatTurnWork(scopeId: string, input: SessionChatTurnWorkRead): Promise<BackendResult<SessionChatTurnWorkReply>>;
  sessionChatToolDetails(scopeId: string, input: SessionChatToolDetailsRead): Promise<BackendResult<SessionChatToolDetailsReply>>;
  sessionChatDelivery(scopeId: string, input: SessionChatDeliveryRead): Promise<BackendResult<SessionChatDelivery>>;
  sessionChatCommand(scopeId: string, input: SessionChatCommand): Promise<BackendResult<SessionChatCommandReply>>;
  sessionChatCancel(scopeId: string, requestId: string): Promise<void>;
  sessionChatMedia(scopeId: string, input: SessionChatMediaRead): Promise<BackendResult<SessionChatMedia>>;
  sessionChatAgent(scopeId: string, input: SessionChatAgentRead): Promise<BackendResult<SessionChatAgentPage>>;
  sessionChatContent(scopeId: string, input: SessionChatContentRead): Promise<BackendResult<SessionChatContent>>;
  sessionChatPromptEdit(scopeId: string, input: SessionChatPromptEditRead): Promise<BackendResult<SessionChatPromptEdit>>;
}

export interface TaskReviewApi {
  taskReviewList(scopeId: string, input: TaskReviewRead): Promise<BackendResult<TaskReviewPage>>;
  taskReviewFile(scopeId: string, input: TaskReviewFileRead): Promise<BackendResult<TaskReviewFilePage>>;
  taskReviewCancel(scopeId: string, requestId: string): Promise<void>;
}

export interface BackendApi extends WorkspaceApi, SessionChatApi, TaskReviewApi {
  /** A page advances the resume cursor only after the receiver accepts it. */
  sessionChatStream(
    scopeId: string,
    watch: SessionChatWatch,
    receive: (event: SessionChatStreamEvent) => boolean | Promise<boolean>,
  ): { readonly started: Promise<BackendResult<{ readonly accepted: true }>>; close(): void };
  backendInfo(scopeId: string): Promise<BackendResult<BackendInfo>>;
}
