import { app, autoUpdater, dialog, shell } from 'electron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { broadcast, handleForWindow, type TrustedSender } from '../ipc';
import { installation, projectUrl } from './feed';
import { DesktopUpdates } from './manager';
import { prepareWindows, replaceAppImage, verifyInstaller } from './install';
import { stageMacUpdate } from './mac';

export function registerUpdateIpc(trusted: TrustedSender, updates: DesktopUpdates): () => void {
  const handlers = [
    handleForWindow('update:state', trusted, (_id, ...args) => {
      if (args.length) throw new Error('Unexpected update arguments');
      return updates.state;
    }),
    handleForWindow('update:action', trusted, (_id, ...args) => {
      if (args.length !== 1 || typeof args[0] !== 'string') throw new Error('Expected update action');
      return updates.action(args[0]);
    }),
    handleForWindow('update:automatic', trusted, (_id, ...args) => {
      if (args.length !== 1 || typeof args[0] !== 'boolean') throw new Error('Expected automatic check preference');
      return updates.setAutomatic(args[0]);
    }),
  ];
  return () => handlers.forEach(remove => remove());
}

export async function desktopUpdates(userData: string, trusted: TrustedSender) {
  const image = process.env['APPIMAGE'];
  const metadata: unknown = app.isPackaged
    ? await readFile(join(__dirname, '../backend-release.json'), 'utf8').then(text => JSON.parse(text)).catch(() => null)
    : null;
  const current = installation(metadata, process.platform, process.arch, !!image);
  let pending: { file: string; digest: string } | undefined;
  let closing = false;
  const updates = new DesktopUpdates({
    current, root: join(userData, 'updates'),
    publish: state => broadcast('update:changed', state),
    open: url => shell.openExternal(url),
    install: async (file, digest) => {
      if (!current || closing) return false;
      const deb = current.installer === 'deb';
      const choice = await dialog.showMessageBox({
        type: 'question', message: deb ? 'Quit and open the package installer?' : 'Quit and update Elevenex Desktop?',
        detail: 'All Elevenex windows will close. Local agents and terminals may stop. Save your work before continuing.',
        buttons: ['Keep working', deb ? 'Open installer' : 'Quit and update'], defaultId: 0, cancelId: 0,
      });
      if (choice.response !== 1 || closing) return false;
      await verifyInstaller(file, digest);
      if (current.installer === 'nsis') await prepareWindows(file);
      if (current.installer === 'mac') await stageMacUpdate(autoUpdater, file);
      if (closing) return false;
      pending = { file, digest };
      app.quit();
      return true;
    },
  });
  const unregister = registerUpdateIpc(trusted, updates);
  // Squirrel can emit an error after its staging timeout or during quitAndInstall.
  const nativeError = () => console.error('The native macOS updater reported an error.');
  if (current?.installer === 'mac') autoUpdater.on('error', nativeError);
  await updates.start();
  return {
    dispose() {
      unregister();
      if (current?.installer === 'mac') autoUpdater.off('error', nativeError);
      void updates.dispose();
    },
    cancelQuit() { pending = undefined; updates.shutdownCancelled(); },
    async quit() {
      closing = true;
      await updates.dispose();
      if (pending && current) {
        const { file, digest } = pending;
        try {
          if (current.installer === 'mac') {
            autoUpdater.quitAndInstall();
            return;
          }
          if (current.installer === 'appimage' && image) {
            await replaceAppImage(file, digest, image, process.env['APPDIR'] ?? '', process.execPath);
            app.relaunch({ execPath: image, args: [] });
          } else {
            await verifyInstaller(file, digest);
            if (await shell.openPath(file)) throw new Error('Unable to open installer');
          }
        } catch {
          const choice = await dialog.showMessageBox({ type: 'error', message: 'Couldn’t start the update',
            detail: 'Reopen Elevenex and try again or download an installer from GitHub.',
            buttons: ['Close', 'GitHub releases'], defaultId: 0, cancelId: 0 });
          if (choice.response === 1) await shell.openExternal(projectUrl + '/releases').catch(() => undefined);
        }
      }
      app.quit();
    },
  };
}
