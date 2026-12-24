import type { InvokeContracts } from '@elevenex/shared';
import { handleForWindow, type TrustedSender } from '../ipc';
import type { BackendManager } from '../backend/manager';
import type { RemoteManager } from './manager';
import { arity } from './validation';
import { BrowserWindow, dialog, shell } from 'electron';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function registerRemoteIpc(remote: RemoteManager, backend: BackendManager, trusted: TrustedSender): () => void {
  const cleanup: (() => void)[] = [];
  const register = <C extends keyof InvokeContracts>(channel: C, count: number, handler: (windowId: number, ...args: InvokeContracts[C]['args']) => InvokeContracts[C]['result'] | Promise<InvokeContracts[C]['result']>) => {
    cleanup.push(handleForWindow(channel, trusted, (windowId, ...args) => { arity(args, count); return handler(windowId, ...args); }));
  };
  register('remote:hosts', 0, () => remote.hosts());
  register('remote:choose-file', 1, async (windowId, kind) => {
    if (kind !== 'identity' && kind !== 'config') throw new Error('Invalid SSH file kind');
    const window = BrowserWindow.getAllWindows().find(window => window.webContents.id === windowId);
    if (!window || window.isDestroyed()) throw new Error('Window is no longer available');
    const result = await dialog.showOpenDialog(window, { title: kind === 'identity' ? 'Choose SSH identity' : 'Choose SSH config',
      defaultPath: join(homedir(), '.ssh'), properties: ['openFile', 'showHiddenFiles'],
    });
    if (window.isDestroyed() || result.canceled || !result.filePaths[0]) return null;
    const path = result.filePaths[0]; remote.grantFile(kind, path); return path;
  });
  register('remote:save-host', 2, (_window, input, id) => remote.saveHost(input, id));
  register('remote:remove-host', 1, (_window, id) => remote.removeHost(id));
  register('workspace:waiting-read', 1, (window, expected) => remote.waitingRead(window, expected));
  register('workspace:waiting-save', 3, (window, expected, identity, input) => remote.waitingSave(window, expected, identity, input));
  register('session-chat:draft-read', 2, (window, expected, target) => remote.chatDraftRead(window, expected, target));
  register('session-chat:draft-save', 3, (window, expected, identity, edit) => remote.chatDraftSave(window, expected, identity, edit));
  register('environment:status', 0, window => remote.snapshot(window));
  register('environment:select', 1, (window, input) => remote.select(window, input));
  register('environment:context', 2, (window, input, expected) => remote.saveContext(window, input, expected));
  register('environment:backend-status', 0, window => remote.backendStatus(window, backend.snapshot()));
  register('remote:retry', 0, window => remote.retry(window));
  register('remote:force-update', 2, (window, hostId, instance) => {
    if (typeof hostId !== 'string' || typeof instance !== 'string') throw new Error('Invalid remote update');
    remote.forceUpdate(window, hostId, instance);
  });
  register('remote:start-without-apps', 1, (window, hostId) => {
    if (typeof hostId !== 'string') throw new Error('Invalid remote host');
    return remote.startWithoutApps(window, hostId);
  });
  register('remote:upload-engine', 1, (window, hostId) => {
    if (typeof hostId !== 'string') throw new Error('Invalid remote host');
    return remote.uploadEngine(window, hostId);
  });
  register('remote:use-desktop-session', 1, (window, hostId) => {
    if (typeof hostId !== 'string') throw new Error('Invalid remote host');
    return remote.useDesktopSession(window, hostId);
  });
  register('remote:pause', 0, window => remote.disconnect(window, true));
  register('remote:disconnect', 0, window => remote.disconnect(window));
  register('remote:answer', 2, (window, id, answer) => remote.answer(window, id, answer));
  register('remote:add-forward', 1, (window, input) => remote.addForward(window, input));
  register('remote:retry-forward', 1, (window, id) => remote.retryForward(window, id));
  register('remote:remove-forward', 1, (window, id) => remote.removeForward(window, id));
  register('remote:diagnostics', 0, window => remote.diagnostics(window));
  // A fixed system URL: the renderer cannot choose what is opened.
  register('remote:open-local-network-settings', 0, async () => {
    if (process.platform !== 'darwin') throw new Error('Local Network privacy settings exist only on macOS');
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork');
  });
  return () => { for (const stop of cleanup) stop(); };
}
