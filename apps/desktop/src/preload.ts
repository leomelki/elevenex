import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopPlatform, ElevenexBridge, Invoke, PortContracts, Subscribe } from '@elevenex/shared';

// Type-only workspace imports: a sandboxed preload may require Electron only.
const invoke: Invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const subscribe: Subscribe = (channel, listener) => {
  const handler = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value);
  ipcRenderer.on(channel, handler);
  // EventEmitter returns ipcRenderer itself. Never return that privileged object
  // through contextBridge; unsubscribe is a void operation.
  return () => { ipcRenderer.removeListener(channel, handler); };
};

/** The port stays here. The page gets functions, never the object. */
function openPort<C extends keyof PortContracts>(channel: C, args: PortContracts[C]['args'], receive: (value: PortContracts[C]['down']) => void) {
  const { port1: port, port2 } = new MessageChannel();
  port.onmessage = ({ data }: MessageEvent<PortContracts[C]['down']>) => { receive(data); };
  ipcRenderer.postMessage(channel, args, [port2]);
  return {
    send: (message: PortContracts[C]['up']): void => { port.postMessage(JSON.stringify(message)); },
    close: (): void => { port.close(); },
  };
}

const bridge = Object.freeze<ElevenexBridge>({
  taskAppList: (...args) => invoke('task-app:list', ...args),
  taskAppOutput: (...args) => invoke('task-app:output', ...args),
  taskAppAct: (...args) => invoke('task-app:act', ...args),
  taskAppView: (scope, task, run, receive) => openPort('task-app:view', [scope, task, run], receive),
  taskAppPopOut: (...args) => invoke('task-app:pop-out', ...args),
  taskAppWindowContext: (...args) => invoke('task-app:window', ...args),
  taskTerminalPreferences: scope => invoke('task-terminal:preferences', scope),
  taskTerminalSavePreferences: (scope, value) => invoke('task-terminal:save-preferences', scope, value),
  taskTerminalView: (scope, shown, receive) => openPort('task-terminal:view', [scope, shown], receive),
  taskTerminalContext: (scope, input) => invoke('task-terminal:context', scope, input),
  onCodeExitRequested: listener => subscribe('code:exit-requested', listener),
  onCodeChanged: listener => subscribe('code:changed', listener),
  codeRecover: target => invoke('code:recover', target),
  codeDetach: target => invoke('code:detach', target),
  codeWindowContext: () => invoke('code:window-context'),
  codeOpen: target => invoke('code:open', target),
  codePresent: (target, presentation) => invoke('code:present', target, presentation),
  codeOpenFile: (target, file) => invoke('code:open-file', target, file),
  codeAction: (target, action) => invoke('code:action', target, action),
  codeFocus: (target, frameAlreadyFocused) => frameAlreadyFocused ? invoke('code:focus', target, true) : invoke('code:focus', target),
  codeRelease: target => invoke('code:release', target),
  taskBrowserDetach: (scope, task, tab, context) => invoke('task-browser:detach', scope, task, tab, context),
  taskBrowserReturn: (...args) => invoke('task-browser:return', ...args),
  taskBrowserWindow: () => invoke('task-browser:window'),
  taskBrowserWindowAction: action => invoke('task-browser:window-action', action),
  onTaskBrowserWindowChanged: listener => subscribe('task-browser:window-changed', listener),
  onTaskBrowserRevealTask: listener => subscribe('task-browser:reveal-task', listener),
  taskBrowserAttach: (scope, task, tab, contentsId) => invoke('task-browser:attach', scope, task, tab, contentsId),
  taskBrowserSurfaces: () => invoke('task-browser:surfaces'),
  taskBrowserPresentation: (scope, task, tab, presentation) => invoke('task-browser:presentation', scope, task, tab, presentation),
  taskBrowserFrameAck: (scope, task, tab, stream, sequence, decoded) => decoded === undefined ? invoke('task-browser:frame-ack', scope, task, tab, stream, sequence) : invoke('task-browser:frame-ack', scope, task, tab, stream, sequence, decoded),
  taskBrowserInput: (scope, task, tab, generation, input) => invoke('task-browser:input', scope, task, tab, generation, input),
  onTaskBrowserSurfacesChanged: listener => subscribe('task-browser:surfaces-changed', listener),
  onTaskBrowserFrame: listener => subscribe('task-browser:frame', listener),
  taskBrowserConfigure: (scope, task, placement) => invoke('task-browser:configure', scope, task, placement),
  taskBrowserRead: (scope, task) => invoke('task-browser:read', scope, task),
  taskBrowserPreview: (scope, task) => invoke('task-browser:preview', scope, task),
  taskBrowserCommand: (scope, task, input) => invoke('task-browser:command', scope, task, input),
  taskBrowserLayout: (scope, task, input) => invoke('task-browser:layout', scope, task, input),
  taskBrowserHide: (scope, task) => invoke('task-browser:hide', scope, task),
  taskBrowserDeactivate: (scope, task) => invoke('task-browser:deactivate', scope, task),
  onTaskBrowserChanged: listener => subscribe('task-browser:changed', listener),
  taskTerminalOpenPort: (scope, input) => invoke('task-terminal:open-port', scope, input),
  taskTerminalCopyPort: (scope, input) => invoke('task-terminal:copy-port', scope, input),
  taskTerminalList: (scope, task) => invoke('task-terminal:list', scope, task),
  taskTerminalCreate: (scope, input) => invoke('task-terminal:create', scope, input),
  taskTerminalAction: (scope, input) => invoke('task-terminal:action', scope, input),
  taskTerminalClose: (scope, input) => invoke('task-terminal:close', scope, input),
  taskReviewOpenWindow: (...args) => invoke('task-review:open-window', ...args),
  taskReviewWindow: (...args) => invoke('task-review:window', ...args),
  sessionChatDraftRead: (expected, target) => invoke('session-chat:draft-read', expected, target),
  sessionChatDraftSave: (expected, identity, edit) => invoke('session-chat:draft-save', expected, identity, edit),
  platform: process.platform as DesktopPlatform,
  machineState: () => invoke('machines:state'),
  connectAction: action => invoke('machines:connect', action),
  editMachine: (selection, input) => invoke('machines:edit', selection, input),
  disconnectMachine: hostId => invoke('machines:disconnect', hostId),
  removeMachine: (hostId, confirmWindows) => invoke('machines:remove', hostId, confirmWindows),
  undoRemoveMachine: token => invoke('machines:undo-remove', token),
  dismissMachineRemoval: token => invoke('machines:dismiss-removal', token),
  markMachineOpened: selection => invoke('machines:opened', selection),
  openMachineWindow: selection => invoke('machines:new-window', selection),
  sshHostSuggestions: query => invoke('machines:ssh-hosts', query),
  onMachineStateChanged: listener => subscribe('machines:changed', listener),
  appVersion: () => invoke('app:version'),
  desktopUpdate: () => invoke('update:state'),
  desktopUpdateAction: action => invoke('update:action', action),
  setAutomaticUpdateChecks: enabled => invoke('update:automatic', enabled),
  onDesktopUpdate: listener => subscribe('update:changed', listener),
  writeClipboardText: text => invoke('clipboard:write-text', text),
  gitStatus: (path: string) => invoke('git:status', path),
  onThemeChanged: (listener) => subscribe('theme:changed', listener),
  onTitleBarPressed: listener => subscribe('window:title-bar-pressed', () => listener()),
  windowHidden: () => invoke('window:hidden'),
  onWindowHiddenChanged: listener => subscribe('window:hidden-changed', listener),
  backendStatus: () => invoke('backend:status'),
  retryBackend: () => invoke('backend:retry'),
  restartBackend: () => invoke('backend:restart'),
  onBackendChanged: (listener) => subscribe('backend:changed', listener),
  backendClientState: () => invoke('backend-client:state'),
  workspaceWaitingRead: expected => invoke('workspace:waiting-read', expected),
  workspaceWaitingSave: (expected, identity, input) => invoke('workspace:waiting-save', expected, identity, input),
  startWritingRead: machine => invoke('start:writing-read', machine),
  startWritingSave: (machine, identity, input) => invoke('start:writing-save', machine, identity, input),
  taskArtefactList: (scopeId, taskId, after) => invoke('task-artefact:list', scopeId, taskId, after),
  taskArtefactVersions: (scopeId, taskId, id, after) => invoke('task-artefact:versions', scopeId, taskId, id, after),
  taskArtefactOpen: (scopeId, address, requestId) => invoke('task-artefact:open', scopeId, address, requestId),
  taskArtefactRelease: (scopeId, requestId) => invoke('task-artefact:release', scopeId, requestId),
  onBackendClientChanged: (listener) => subscribe('backend-client:changed', listener),
  remoteHosts: () => invoke('remote:hosts'),
  chooseRemoteSshFile: kind => invoke('remote:choose-file', kind),
  saveRemoteHost: (host, id) => invoke('remote:save-host', host, id),
  removeRemoteHost: id => invoke('remote:remove-host', id),
  environmentStatus: () => invoke('environment:status'),
  environmentBackendStatus: () => invoke('environment:backend-status'),
  selectEnvironment: selection => invoke('environment:select', selection),
  saveEnvironmentContext: (context, expected) => invoke('environment:context', context, expected),
  retryRemote: () => invoke('remote:retry'),
  forceRemoteUpdate: hostId => invoke('remote:force-update', hostId),
  useRemoteDesktopSession: hostId => invoke('remote:use-desktop-session', hostId),
  pauseRemoteRecovery: () => invoke('remote:pause'),
  disconnectRemote: () => invoke('remote:disconnect'),
  answerRemoteChallenge: (id, answer) => invoke('remote:answer', id, answer),
  addRemoteForward: forward => invoke('remote:add-forward', forward),
  retryRemoteForward: id => invoke('remote:retry-forward', id),
  removeRemoteForward: id => invoke('remote:remove-forward', id),
  remoteDiagnostics: () => invoke('remote:diagnostics'),
  openLocalNetworkSettings: () => invoke('remote:open-local-network-settings'),
  onEnvironmentChanged: listener => subscribe('environment:changed', listener),
});

// An editor is an unprivileged cross-origin subframe of the app window.
if (process.isMainFrame) contextBridge.exposeInMainWorld('elevenex', bridge);
