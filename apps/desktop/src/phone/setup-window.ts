import { BrowserWindow, dialog, nativeTheme, screen, session } from 'electron';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadPromptAssets } from '../browser/webauthn-broker';
import { promptBackground } from '../browser/webauthn-prompt-document';
import { PhoneSettingsError, type PhoneSettings } from './config';
import type { PhoneSetup } from './setup';
import { choiceProgram, type SetupFocus } from './setup-controls';
import { setupDocument } from './setup-document';

async function pickFile(window: BrowserWindow, kind: 'chain' | 'key', folder?: string) {
  const chain = kind === 'chain';
  const title = chain ? 'Choose the PEM certificate chain' : 'Choose the matching PEM private key';
  const result = await dialog.showOpenDialog(window, {
    title, message: title, defaultPath: folder, buttonLabel: chain ? 'Choose chain' : 'Choose key',
    properties: ['openFile', 'dontAddToRecent'],
    filters: [
      { name: chain ? 'PEM certificate chain' : 'PEM private key', extensions: chain ? ['pem', 'crt', 'cer'] : ['key', 'pem'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (result.canceled === false && result.filePaths.length === 1) return result.filePaths[0];
  return undefined;
}

/** One ephemeral document in a separate session, like the native passkey
 * prompt. No preload, network, renderer IPC or access decisions in this sheet. */
export async function showPhoneSetup(parent: BrowserWindow, setup: PhoneSetup, signal: AbortSignal,
  trusted: () => boolean, problem = ''): Promise<PhoneSettings | undefined> {
  const [assets, mono] = await Promise.all([
    loadPromptAssets(),
    readFile(join(__dirname, '../../renderer/fonts/geist-mono.woff2'), 'base64').catch(() => ''),
  ]);
  if (signal.aborted || !trusted()) return;
  const url = 'app://phone-setup/' + randomUUID();
  const page = setupDocument(assets, mono, randomBytes(18).toString('base64'));
  const profile = session.fromPartition('elevenex-phone-setup', { cache: false });
  profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  profile.setPermissionCheckHandler(() => false);
  profile.setDevicePermissionHandler(() => false);
  const area = screen.getDisplayMatching(parent.getBounds()).workAreaSize;
  const sheet = new BrowserWindow({
    parent, modal: true, show: false, useContentSize: true, title: 'Pair Web Browser · Elevenex',
    width: Math.min(area.width - 32, 520), height: Math.min(area.height - 80, 636), minWidth: 340, minHeight: 380,
    minimizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: promptBackground(assets.tokens, nativeTheme.shouldUseDarkColors),
    webPreferences: {
      session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      devTools: false, spellcheck: false, navigateOnDragDrop: false, disableDialogs: true,
    },
  });
  const contents = sheet.webContents;
  const dismiss = () => { if (!sheet.isDestroyed()) sheet.destroy(); };
  const closed = new Promise<undefined>(resolve => sheet.once('closed', () => resolve(undefined)));
  signal.addEventListener('abort', dismiss, { once: true });
  parent.once('closed', dismiss);
  try {
    profile.protocol.handle('app', request => {
      if (request.url !== url || request.method !== 'GET') return new Response(null, { status: 403 });
      return new Response(page.html, { headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': page.policy,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    });
    profile.webRequest.onBeforeRequest((request, done) => done({
      cancel: request.webContentsId !== contents.id || request.url !== url || request.resourceType !== 'mainFrame',
    }));
    sheet.setMenu(null);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.once('render-process-gone', dismiss);
    await sheet.loadURL(url);
    if (sheet.isDestroyed()) return;
    contents.once('did-start-navigation', dismiss);
    const frame = contents.mainFrame;
    const current = () => !signal.aborted && !sheet.isDestroyed() && !contents.isDestroyed() &&
      frame === contents.mainFrame && frame.url === url && trusted();
    let focus: SetupFocus | undefined;
    let folder: string | undefined;
    while (current()) {
      const choice = contents.executeJavaScript(choiceProgram(setup.view(), problem, focus));
      if (!sheet.isVisible()) { sheet.show(); sheet.focus(); }
      const result: unknown = await Promise.race([choice, closed]);
      if (!current() || !sheet.isFocused() || !result || result === 'cancel') return;
      try {
        if (result === 'chain' || result === 'key') {
          focus = result;
          const file = await Promise.race([pickFile(sheet, result, folder), closed]);
          if (!current()) return;
          if (!file) continue;
          if (result === 'chain') await setup.chooseCertificate(file);
          else await setup.chooseKey(file);
          focus = result === 'chain' ? 'key' : 'address';
          folder = dirname(file);
        } else if (result === 'refresh') {
          focus = 'refresh';
          setup.refresh();
        } else if (typeof result === 'object') {
          focus = 'save';
          const settings = await setup.save(result, current);
          return current() ? settings : undefined;
        } else return;
        problem = '';
      } catch (error) {
        problem = error instanceof PhoneSettingsError ? error.message :
          'Couldn’t complete that step. Check the files and network, then try again or cancel.';
      }
    }
    return undefined;
  } catch (error) {
    if (!sheet.isDestroyed() && !signal.aborted) throw error;
    return undefined;
  } finally {
    signal.removeEventListener('abort', dismiss);
    parent.off('closed', dismiss);
    dismiss();
    profile.webRequest.onBeforeRequest(null);
    profile.protocol.unhandle('app');
    if (!signal.aborted && trusted()) parent.focus();
  }
}
