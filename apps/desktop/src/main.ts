import { registerTaskReview } from './backend-client/task-review';
import { registerTaskApps } from './task-apps/ipc';
import { ArtefactFrames } from './artefacts/frames';
import { registerTaskArtefacts } from './artefacts/ipc';
import { CodeSurfaces } from './code/surfaces';
import { registerCodeIpc } from './code/ipc';
import { app, BrowserWindow, Menu, clipboard, dialog, net, nativeTheme, powerMonitor, protocol, session, shell, systemPreferences, type WebContents, type WebFrameMain } from 'electron';
import { registerTerminalPorts } from './backend-client/terminal-ports';
import { TerminalLifetime } from './backend-client/terminal-lifetime';
import { TerminalPreferences } from './backend-client/terminal-preferences';
import { registerTaskBrowser } from './browser/application';
import { readFile, realpath } from 'node:fs/promises';
import { extname, join, relative, isAbsolute } from 'node:path';
import { randomBytes } from 'node:crypto';
import { broadcast, handle, handleForWindow, sendToWindow } from './ipc';
import { APP_ORIGIN, contentSecurityPolicy, isAppUrl, isExternalUrl, rendererPath } from './security';
import { WindowStateStore } from './window-state';
import { WindowChrome } from './window-chrome';
import { observeTitleBarPress } from './title-bar-press';
import { engineBinary } from './backend/binary';
import { startEngine } from './backend/engine';
import { BackendManager } from './backend/manager';
import { registerBackendIpc } from './backend/ipc';
import { notifyRecovery } from './remote/recovery-notifications';
import { monitorNetwork } from './remote/network-monitor';
import { ConnectDesktop } from './connect/desktop';
import { RemoteManager, type RemoteManagerOptions } from './remote/manager';
import { SshEnvironment } from './remote/ssh-environment';
import { registerRemoteIpc } from './remote/ipc';
import { developmentEngines } from './remote/development';
import { EngineFiles } from './remote/engine-files';
import { releasedEngines } from './remote/release';
import { desktopProfile } from './profile';
import { createBackendClient } from './backend-client/application';
import { registerBackendClientIpc } from './backend-client/ipc';
import { DesktopClientSessions } from './backend-client/client-sessions';
import { BackendGateway } from './backend-client/gateway';
import type { CodeWindowContext, EnvironmentSelection } from '@elevenex/shared';
import { MachineApplication } from './machines/application';
import { MachinePreferences } from './machines/preferences';
import { registerMachineIpc } from './machines/ipc';
import { applicationIcon, installApplicationIdentity } from './application-identity';
import { desktopUpdates } from './updates/application';
import { registerClipboardIpc } from './clipboard';
import { PhoneMenu } from './phone/menu';

protocol.registerSchemesAsPrivileged([{
  scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true },
}]);

// Never let an environment variable choose remote content in a packaged app.
const devUrl = app.isPackaged ? undefined : process.env['ELEVENEX_RENDERER_URL'];
if (devUrl) {
  const url = new URL(devUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) {
    throw new Error('The development renderer must use loopback HTTP');
  }
}

const profile = desktopProfile(app.isPackaged);
// Electron also uses the app name for its Windows singleton startup mutex.
app.setName(profile.userDataName);
const taskRunDirectory = app.isPackaged ? undefined : process.env['ELEVENEX_TASK_APP_RUNTIME_DIR'] || undefined;
if (taskRunDirectory && !isAbsolute(taskRunDirectory)) throw new Error('Expected an absolute task app runtime directory');
const userData = taskRunDirectory ?? (app.commandLine.getSwitchValue('user-data-dir')
  ? app.getPath('userData')
  : join(app.getPath('appData'), profile.userDataName));
app.setPath('userData', userData);
app.setPath('sessionData', userData);

// Acquire the profile lock before constructing services that own mutable state.
if (!app.requestSingleInstanceLock()) {
  console.info(`${app.name} could not acquire its instance lock for ${userData}`);
  app.exit(0);
}

const state = new WindowStateStore(join(userData, 'window-state.json'));
const rendererRoot = join(__dirname, '../renderer');
const runtimeRoot = taskRunDirectory ? join(taskRunDirectory, 'runtime') : profile.root;
const localEngine = (): readonly [string] => [engineBinary(app.isPackaged, process.resourcesPath)];
const backend = new BackendManager(async signal =>
  startEngine(localEngine(), join(runtimeRoot, 'engine'), signal));
const remoteDevelopment = developmentEngines(app.isPackaged);
// Finder/Dock launches lack the terminal PATH that ssh_config commands rely on.
const sshEnvironment = new SshEnvironment();
const remoteOptions: RemoteManagerOptions = {
  startLocal: () => { void backend.start(); },
  monitorNetwork: changed => monitorNetwork(() => net.isOnline(), changed),
  environment: signal => sshEnvironment.read(signal),
  settingsPath: join(userData, 'remote-settings.json'),
  helper: app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked/dist/remote/askpass-helper.js') : join(__dirname, 'remote/askpass-helper.js'),
  engines: remoteDevelopment?.engines ?? releasedEngines(__dirname),
  files: new EngineFiles(join(runtimeRoot, 'server-engines')),
  namespace: remoteDevelopment?.namespace,
};
const remote: RemoteManager = new RemoteManager({ ...remoteOptions, connectDevice: options => account.connect(options) });
const account = new ConnectDesktop(remote, remoteOptions, backend, localEngine, join(userData, 'connect.v1'), url => shell.openExternal(url),
  async (windowId, accountId) => {
    const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed() && item.webContents.id === windowId);
    if (!window || !window.isFocused()) return false;
    const frame = window.webContents.mainFrame;
    const [provider, subject] = accountId.split(':');
    const label = (provider === 'github' ? 'GitHub' : 'Google') + ' · ' + subject;
    const result = await dialog.showMessageBox(window, {
      type: 'question', title: 'Elevenex Connect', message: 'Allow remote access to this computer?',
      detail: 'Devices approved on your account (' + label + ') can read files and run commands as you whenever Elevenex runs. Sharing stays on after restart until you stop it in Machines.',
      buttons: ['Cancel', 'Allow remote access'], defaultId: 0, cancelId: 0,
    });
    return result.response === 1 && !window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents.mainFrame === frame;
  });
const backendClient = createBackendClient(backend, remote,
  (windowId, snapshot) => sendToWindow(windowId, 'backend-client:changed', snapshot));
const shellOrigin = devUrl ? new URL(devUrl).origin : APP_ORIGIN;
let backendGateway: BackendGateway;
const artefactFrames = new ArtefactFrames();
let artefacts: ReturnType<typeof registerTaskArtefacts> | undefined;
const code = new CodeSurfaces(backendClient.client, join(userData, 'code-runtimes'), join(rendererRoot, 'fonts'), (windowId, target, snapshot) => sendToWindow(windowId, 'code:changed', { target, state: snapshot }), (windowId, target) => sendToWindow(windowId, 'code:exit-requested', target), (context, configurationIdentity) => createWindow(context.selection, context, configurationIdentity), shellOrigin, artefactFrames);
const machinePreferences = new MachinePreferences(join(userData, 'machine-preferences.json'));
let taskBrowser: ReturnType<typeof registerTaskBrowser> | undefined;
const phone = new PhoneMenu(userData, backendClient.client, remote, machinePreferences, trusted,
  (window, scope, task) => taskBrowser?.taskFinished(window, scope, task));
const terminalPreferences = new TerminalPreferences(join(userData, 'terminal-preferences.json'));
let terminals = new TerminalLifetime();
const machines = new MachineApplication(backend, remote, machinePreferences,
  (windowId, snapshot) => sendToWindow(windowId, 'machines:changed', snapshot), account);

const windowChrome = new WindowChrome(nativeTheme, systemPreferences);

let windowsReady = false;
let disposeIdentity: (() => void) | undefined;
app.on('second-instance', () => {
  if (!windowsReady) return;
  const window = BrowserWindow.getAllWindows()[0] ?? createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});

function trusted(frame: WebFrameMain | null, contents: WebContents): boolean {
  return !!frame && frame === contents.mainFrame && isAppUrl(frame.url, devUrl)
    && BrowserWindow.getAllWindows().some((window) => window.webContents === contents);
}

function openExternal(url: string): void {
  if (isExternalUrl(url)) void shell.openExternal(url).catch(console.error);
}

function windowHidden(window: BrowserWindow): boolean {
  return !window.isVisible() || window.isMinimized();
}

function createWindow(launchSelection?: EnvironmentSelection | null, editorContext?: CodeWindowContext, editorConfiguration?: string, companion?: 'apps' | 'browser' | 'review'): BrowserWindow {
  const browserOnly = companion === 'browser';
  const chromeKind = companion ?? 'shell';
  const window = new BrowserWindow({
    ...(companion ? { width: 1120, height: 800, minWidth: 400, minHeight: 320 } : state.options()),
    title: editorContext ? 'Code · ' + (editorContext.state.taskName ?? 'Task') : companion === 'apps' ? 'Apps · Elevenex' : companion === 'review' ? 'Changes · Elevenex' : 'Elevenex',
    icon: applicationIcon,
    show: false,
    ...windowChrome.options(chromeKind),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: companion !== 'review',
    },
  });
  windowChrome.attach(window, chromeKind);
  const contents = window.webContents;
  // Author scripts in artefact frames share this WebContents. They must not have a direct UDP path.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  let hidden = windowHidden(window);
  const publishVisibility = () => {
    const next = windowHidden(window);
    if (hidden === next) return;
    hidden = next;
    if (!contents.isDestroyed()) contents.send('window:hidden-changed', hidden);
  };
  window.on('show', publishVisibility);
  window.on('hide', publishVisibility);
  window.on('minimize', publishVisibility);
  window.on('restore', publishVisibility);
  observeTitleBarPress(window, () => {
    if (!contents.isDestroyed() && isAppUrl(contents.getURL(), devUrl)) {
      sendToWindow(contents.id, 'window:title-bar-pressed', undefined);
    }
  });
  if (!companion) state.attach(window);
  if (!companion && !editorContext) phone.attach(window);
  const stopCodeFrames = code.attachWindow(window.webContents, devUrl, backendGateway);
  window.once('closed', stopCodeFrames);
  // Home is passive on launch. Restore domain context when a machine is chosen,
  // but do not open a saved SSH host merely because the app started.
  if (!browserOnly) remote.attach(window.webContents.id, launchSelection ?? null);
  const windowId = window.webContents.id;
  if (!browserOnly) machines.attach(windowId, launchSelection ?? null);
  if (editorContext && editorConfiguration) code.registerWindow(windowId, editorContext, editorConfiguration);
  if (launchSelection && (!editorConfiguration || remote.backendCacheIdentity(windowId) === editorConfiguration)) void remote.select(windowId, launchSelection).catch(() => {
    // The renderer can retry from Home; never abandon a newly created window.
    console.error('Could not select the requested machine');
  });
  if (!browserOnly) backendClient.client.attach(windowId);
  window.webContents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) { artefacts?.close(windowId); code.detachWindow(windowId); backendClient.client.reset(windowId); }
  });
  window.webContents.on('render-process-gone', () => { artefacts?.close(windowId); code.detachWindow(windowId); backendClient.client.reset(windowId); });
  let editorCloseAccepted = false, editorClosePending = false;
  window.on('close', event => {
    if (editorCloseAccepted || quitting) { code.detachWindow(windowId); return; }
    event.preventDefault();
    if (editorClosePending) return;
    editorClosePending = true;
    void code.prepareWindowClose(windowId).then(async accepted => {
      if (!accepted || window.isDestroyed()) return;
      // macOS keeps the app alive after its last window closes. Finish editor
      // backups before terminal cleanup, and keep this close pending for both.
      if (BrowserWindow.getAllWindows().length === 1) {
        await terminals.close();
        terminals = new TerminalLifetime();
      }
      if (!window.isDestroyed()) { editorCloseAccepted = true; window.close(); }
    }).catch(() => undefined).finally(() => { editorClosePending = false; });
  });
  window.once('closed', () => {
    // Let phone-owned shells close on the original connection before its
    // last desktop window gives up the SSH or Connect transport.
    const phoneStopped = phone.stop(window);
    artefacts?.close(windowId);
    code.releaseWindow(windowId, () => {
      machines.detach(windowId);
      backendClient.client.detach(windowId);
      void phoneStopped.then(() => remote.detach(windowId)).catch(() => console.error('Remote window cleanup failed'));
    });
  });
  window.once('ready-to-show', () => window.show());
  contents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url, devUrl)) {
      event.preventDefault();
      openExternal(url);
    }
  });
  // A redirect must never turn a trusted app window into an external site.
  contents.on('will-redirect', (event, url) => {
    if (!isAppUrl(url, devUrl)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event, _preferences, params) => { if (contents.isDestroyed() || !taskBrowser?.permitsGuest(windowId, params)) event.preventDefault(); });
  const rendererUrl = new URL(devUrl ?? `${APP_ORIGIN}/`);
  if (editorContext) rendererUrl.pathname = '/code-window';
  if (companion === 'apps') rendererUrl.pathname = '/app-window';
  if (companion === 'review') rendererUrl.pathname = '/review-window';
  if (browserOnly) rendererUrl.pathname = '/browser-window';
  void window.loadURL(rendererUrl.href).catch((error: unknown) => {
    console.error('Could not load the renderer:', error);
    window.destroy();
  });
  return window;
}

async function registerRendererProtocol(): Promise<void> {
  const root = await realpath(rendererRoot);
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json',
    '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  };
  protocol.handle('app', async (request) => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
    const path = rendererPath(root, request.url);
    if (!path) return new Response(null, { status: 403 });
    try {
      const actual = await realpath(path);
      const child = relative(root, actual);
      if (child.startsWith('..') || isAbsolute(child)) return new Response(null, { status: 403 });
      const nonce = randomBytes(18).toString('base64');
      const bytes = await readFile(actual);
      const html = extname(actual) === '.html';
      const body = html ? bytes.toString('utf8').replaceAll('__ELEVENEX_NONCE__', nonce) : bytes;
      return new Response(request.method === 'HEAD' ? null : body, {
        headers: {
          'Content-Type': mime[extname(actual)] ?? 'application/octet-stream',
          'Content-Security-Policy': contentSecurityPolicy().replaceAll('__ELEVENEX_NONCE__', nonce),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

void app.whenReady().then(async () => {
  // Read the login shell before the first remote connection needs it.
  sshEnvironment.warm();
  // Pointer lock is needed only by the trusted streamed-page canvas. Website
  // guests and editor subframes keep their separate deny-by-default sessions.
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(
    permission === 'pointerLock' && details.isMainFrame && isAppUrl(details.requestingUrl, devUrl) && trusted(contents.mainFrame, contents) && taskBrowser?.permitsPointerLock(contents.id) === true,
  ));
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    permission === 'pointerLock' && details.isMainFrame && !!details.requestingUrl && isAppUrl(details.requestingUrl, devUrl) && !!contents && trusted(contents.mainFrame, contents) && taskBrowser?.permitsPointerLock(contents.id) === true,
  );
  if (devUrl) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({ responseHeaders: {
        ...details.responseHeaders,
        ...(isAppUrl(details.url, devUrl) ? { 'Content-Security-Policy': [contentSecurityPolicy(devUrl)] } : {}),
        'X-Content-Type-Options': ['nosniff'],
      } });
    });
  } else {
    await registerRendererProtocol();
  }
  updates = await desktopUpdates(userData, trusted);
  handle('app:version', trusted, () => app.getVersion());
  const unregisterWindowVisibility = handleForWindow('window:hidden', trusted, (id, ...args) => {
    if (args.length) throw new Error('Window visibility accepts no arguments');
    const window = BrowserWindow.getAllWindows().find(window => window.webContents.id === id);
    return !window || windowHidden(window);
  });
  app.once('will-quit', () => { unregisterWindowVisibility(); updates?.dispose(); });
  const unregisterClipboard = registerClipboardIpc(trusted);
  app.once('will-quit', unregisterClipboard);
  const unsubscribeBackend = registerBackendIpc(backend, trusted);
  app.once('will-quit', unsubscribeBackend);
  const unregisterApps = registerTaskApps(backendClient.client, trusted,
    (selection, _context, configuration) => createWindow(selection, undefined, configuration, 'apps'));
  app.once('will-quit', unregisterApps);
  const unregisterCode = registerCodeIpc(code, trusted);
  app.once('will-quit', unregisterCode);
  artefacts = registerTaskArtefacts(backendClient.client, artefactFrames, trusted, shellOrigin);
  app.once('will-quit', artefacts.dispose);
  const review = registerTaskReview(backendClient.client, trusted,
    (selection, configuration) => createWindow(selection, undefined, configuration, 'review'));
  app.once('will-quit', review.dispose);
  taskBrowser = registerTaskBrowser(backendClient.client, remote, join(userData, 'task-browsers'), trusted, () => createWindow(null, undefined, undefined, 'browser'));
  const clientSessions = new DesktopClientSessions(backendClient.client, (window, scope) => {
    const taskId = review.checkScope(window, scope);
    return taskId === undefined ? { role: 'workspace' } : { role: 'review', taskId };
  });
  backendGateway = new BackendGateway(backendClient.client, trusted, shellOrigin, taskBrowser.taskFinished, clientSessions);
  const unregisterClient = registerBackendClientIpc(backendClient.client, trusted, () => terminals, terminalPreferences,
    app.isPackaged ? undefined : reason => console.warn('Terminal view:', reason));
  const unregisterTerminalPorts = registerTerminalPorts(backendClient.client, remote, trusted, url => shell.openExternal(url), url => clipboard.writeText(url));
  app.once('will-quit', () => { unregisterClient(); unregisterTerminalPorts(); });
  const unregisterRemote = registerRemoteIpc(remote, backend, trusted);
  const unregisterMachines = registerMachineIpc(machines, trusted, selection => { if (windowsReady) createWindow(selection); });
  app.once('will-quit', unregisterMachines);
  const unsubscribeRemote = remote.subscribe((windowId, snapshot) => sendToWindow(windowId, 'environment:changed', snapshot));
  const resumed = () => { remote.networkChanged(); account.resume(); };
  const stopRecoveryNotifications = notifyRecovery(remote);
  powerMonitor.on('resume', resumed);
  powerMonitor.on('unlock-screen', resumed);
  app.once('will-quit', () => { stopRecoveryNotifications(); unregisterRemote(); unsubscribeRemote(); sshEnvironment.dispose(); powerMonitor.removeListener('resume', resumed); powerMonitor.removeListener('unlock-screen', resumed); });
  handle('git:status', trusted, (path) => {
    if (typeof path !== 'string' || !path.trim() || path.length > 4096 || path.includes('\0')) {
      throw new Error('A nonempty workspace path is required');
    }
    return { path, branch: 'main', staged: [], modified: ['README.md'], untracked: [], mock: true };
  });
  nativeTheme.themeSource = 'system';
  nativeTheme.on('updated', () => {
    windowChrome.themeChanged();
    broadcast('theme:changed', nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { label: 'File', submenu: [
      { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => { if (windowsReady) createWindow(); } },
      ...phone.items(),
      { role: 'close' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' },
    ] },
    { role: 'windowMenu' },
  ]));
  await Promise.all([state.load(), remote.load(), machinePreferences.load()]);
  void account.load();
  windowsReady = true;
  disposeIdentity = installApplicationIdentity(() => {
    const window = BrowserWindow.getAllWindows()[0] ?? createWindow();
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }, () => { createWindow(); }, phone.items());
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((error: unknown) => {
  console.error(error);
  disposeIdentity?.();
  disposeIdentity = undefined;
  backendClient.dispose();
  const accountClosed = account.dispose();
  machines.dispose();
  void Promise.allSettled([phone.stop(), terminals.close()]).then(() => Promise.allSettled([accountClosed, code.dispose(), backend.dispose(), remote.dispose(), machinePreferences.flush(), terminalPreferences.flush()])).then(() => app.exit(1));
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
let updates: Awaited<ReturnType<typeof desktopUpdates>> | undefined;
let quitting = false;
let shutdownComplete = false;
app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  const phoneStopped = phone.stop();
  void code.dispose().then(async () => {
    await phoneStopped;
    disposeIdentity?.();
    disposeIdentity = undefined;
    backendClient.dispose();
    const accountClosed = account.dispose();
    machines.dispose();
    taskBrowser?.dispose();
    await terminals.close();
    await Promise.allSettled([accountClosed, taskBrowser?.flush(), state.save(), backend.dispose(), remote.dispose(),
      machinePreferences.flush(), terminalPreferences.flush()]);
    shutdownComplete = true;
    if (updates) await updates.quit();
    else app.quit();
  }, async error => {
    updates?.cancelQuit();
    quitting = false;
    await dialog.showMessageBox({ type: 'warning', message: 'Editor changes are still retained in the open window',
      detail: error instanceof Error ? error.message : 'Finish backing up your editor changes before quitting.', buttons: ['Keep open'] });
  });
});
