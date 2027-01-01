import { BrowserWindow, dialog, type MenuItemConstructorOptions } from 'electron';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { BackendClient } from '../backend-client/client';
import type { TrustedSender } from '../ipc';
import type { MachinePreferences } from '../machines/preferences';
import type { RemoteManager } from '../remote/manager';
import { loopback, PhoneSettingsError, type PhoneSettings } from './config';
import { startPhoneHost, type PhoneHost } from './server';
import { PhoneSetup } from './setup';
import { showPhoneSetup } from './setup-window';

interface Pairing {
  readonly window: BrowserWindow;
  readonly machine: string;
  readonly cancel: AbortController;
  device?: string;
  host?: PhoneHost;
}

function label(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 160);
}

const authority = 'The paired browser can read conversations and files, edit projects, use Git, control apps and browsers, and run commands and agents as you.';

async function offerPairing(file: string, { window, machine }: Pairing, signal: AbortSignal,
  valid: () => boolean): Promise<PhoneSettings | undefined> {
  let edit = false;
  while (!signal.aborted && valid()) {
    const setup = new PhoneSetup(file);
    const { settings: saved, problem } = await setup.load();
    if (signal.aborted || !valid()) return;
    if (edit) saved?.key.fill(0);
    const settings = saved && !edit ? saved : await showPhoneSetup(window, setup, signal, valid, problem);
    if (!settings || signal.aborted || !valid()) return;
    const offer = await dialog.showMessageBox(window, {
      type: 'warning', title: 'Elevenex', message: 'Pair a web browser with ' + machine + '?',
      detail: settings.origin + '\n\nStart a private HTTPS listener on ' + settings.listen + ' port ' + settings.port +
        (loopback(settings.listen) ? ' (loopback only).' : '.') +
        ' Only continue if you control this entire site.\n\n' + authority + ' You’ll confirm the browser separately. Pairing leaves Elevenex Connect permissions unchanged.',
      buttons: ['Cancel', 'Start pairing', 'Change settings…'], defaultId: 0, cancelId: 0, signal,
    });
    if (signal.aborted || !valid()) return;
    if (offer.response === 1) {
      setup.verifyInterface(settings.listen);
      return settings;
    }
    settings.key.fill(0);
    if (offer.response !== 2) return;
    edit = true;
  }
  return undefined;
}

function failure(error: unknown, fallback: string): string {
  if (error instanceof PhoneSettingsError) return error.message;
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'EADDRINUSE') return 'That port is in use. Open Pair Web Browser and choose Change settings to use another port.';
    if (error.code === 'EADDRNOTAVAIL') return 'Reconnect to your private network or choose another interface in Pair Web Browser → Change settings.';
    if (error.code === 'EACCES') return 'This port or file is unavailable to your account. Check file permissions or choose a free port above 1023.';
    if (error.code === 'ENOENT') return 'Install a desktop build that includes the web workspace.';
  }
  return fallback;
}

/** Only the native menu can offer access. No renderer or deep link can start
 * a listener, supply a machine, present a code or answer either question. */
export class PhoneMenu {
  private readonly workspaces = new WeakSet<BrowserWindow>();
  private last?: BrowserWindow;
  private active?: Pairing;
  private prompting = false;
  private closing: Promise<void> = Promise.resolve();

  constructor(
    private readonly profile: string,
    private readonly client: BackendClient,
    private readonly remote: RemoteManager,
    private readonly preferences: MachinePreferences,
    private readonly trusted: TrustedSender,
    private readonly finished: (window: number, scope: string, task: number) => void,
  ) {}

  attach(window: BrowserWindow): void {
    this.workspaces.add(window);
    const focus = () => { this.last = window; };
    window.on('focus', focus);
    window.once('closed', () => {
      window.off('focus', focus);
      if (this.last === window) this.last = undefined;
    });
  }

  items(): MenuItemConstructorOptions[] {
    return [
      { label: 'Pair Web Browser…', accelerator: 'CmdOrCtrl+Alt+P', click: () => { void this.request('pair').catch(() => this.stop()); } },
      { label: 'Revoke Web Browser Access…', accelerator: 'CmdOrCtrl+Alt+Shift+P',
        click: () => { void this.request('stop').catch(() => undefined); } },
    ];
  }

  private async request(action: 'pair' | 'stop'): Promise<void> {
    // Both the tray and the menu can fire while a sheet, OS picker, code
    // or confirmation is visible. Stop can always dismiss a pending pairing.
    if (this.active && !this.active.device) {
      if (action === 'stop') await this.stop();
      return;
    }
    if (this.prompting) return;
    this.prompting = true;
    try {
      if (action === 'stop' || this.active) await this.askStop();
      else await this.pair();
    } finally { this.prompting = false; }
  }

  stop(window?: BrowserWindow): Promise<void> {
    const active = this.active;
    if (active && window && active.window !== window) return Promise.resolve();
    if (active) {
      this.active = undefined;
      active.cancel.abort();
      if (active.host) this.closing = active.host.stop();
    }
    return this.closing;
  }

  private async askStop(): Promise<void> {
    const active = this.active;
    if (!active) {
      await dialog.showMessageBox({ type: 'info', message: 'Web browser access is off. Manage Elevenex Connect devices in Machines.', buttons: ['OK'] });
      return;
    }
    const result = await dialog.showMessageBox(active.window, {
      type: 'question', message: 'Revoke web browser access to ' + active.machine + '?',
      detail: 'This closes the private HTTPS listener and revokes “' + active.device + '”. Elevenex will try to close its terminals. ' +
        'Submitted work may continue. Elevenex Connect devices and sharing stay unchanged.',
      buttons: ['Cancel', 'Stop and revoke'], defaultId: 0, cancelId: 0, signal: active.host?.ended ?? active.cancel.signal,
    });
    if (result.response === 1 && this.active === active) await this.stop();
  }

  private async pair(): Promise<void> {
    // A tray click can take focus away. Never upgrade a focused review,
    // app, editor, guest or sign-in window to workspace authority.
    const window = BrowserWindow.getFocusedWindow() ?? this.last;
    if (!window || window.isDestroyed() || !this.workspaces.has(window)) {
      await dialog.showMessageBox({ message: 'Open a machine in an Elevenex workspace window first.', buttons: ['OK'] });
      return;
    }
    const contents = window.webContents, frame = contents.mainFrame, windowId = contents.id;
    const scope = this.client.state(windowId).scope;
    if (!scope || !this.trusted(frame, contents) || !this.remote.backendSelected(windowId)) {
      await dialog.showMessageBox(window, { message: 'Choose a machine and wait for it to connect before pairing a web browser.', buttons: ['OK'] });
      return;
    }
    const selection = scope.environment;
    const host = selection.kind === 'remote' ? this.remote.hosts().find(item => item.id === selection.hostId) : undefined;
    if (selection.kind === 'remote' && !host) return;
    const name = label(host?.name ?? this.preferences.localAppearance?.name ?? hostname()) || 'Computer';
    const target = host ? host.connect ? 'Connect · ' + host.id.slice(0, 12) :
      'SSH · ' + label((host.user ? host.user + '@' : '') + host.host + (host.port ? ':' + host.port : '')) :
      'This computer · ' + label(hostname());
    const machine = name + ' (' + target + ')';
    const cancel = new AbortController();
    const active: Pairing = { window, machine, cancel };
    this.active = active;
    const valid = () => this.active === active && !window.isDestroyed() && !contents.isDestroyed() &&
      contents.mainFrame === frame && this.trusted(frame, contents) && this.client.state(windowId).scope?.id === scope.id &&
      this.remote.backendSelected(windowId);
    let problem = 'Couldn’t open web browser setup. Check that the machine is connected and the desktop profile is readable.';
    try {
      await this.closing;
      if (!valid()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      // Releasing this temporary lease closes setup on document or machine
      // change. The listener acquires its own lease only after native consent.
      const lease = this.client.lease(windowId, scope.id, 'http');
      if (!lease.ok) throw new PhoneSettingsError('Wait for the machine to be ready and try pairing again.');
      const setupSignal = AbortSignal.any([cancel.signal, lease.value.signal]);
      const settings = await offerPairing(join(this.profile, 'phone-host.json'), active, setupSignal, valid)
        .finally(lease.value.release);
      if (!settings || !valid()) return;
      problem = 'Check the machine connection, the web workspace and the address and port in Pair Web Browser → Change settings.';
      active.host = await startPhoneHost(settings, join(__dirname, '../../phone'), {
        client: this.client, windowId, scopeId: scope.id, name,
        taskFinished: task => this.finished(windowId, scope.id, task),
        confirm: async (device, signal) => {
          await showing;
          if (!valid() || signal.aborted) return false;
          const result = await dialog.showMessageBox(window, {
            type: 'warning', title: 'Elevenex', message: 'Allow “' + device + '” to control ' + machine + '?',
            detail: 'Only allow the web browser where you just entered the code at ' + settings.origin +
              '. The browser supplied its name.\n\n' + authority +
              '\n\nAccess ends within eight hours, on machine change or when you close this window. Choose Revoke Web Browser Access in File or the tray. This grants no Connect membership.',
            buttons: ['Deny', 'Allow access'], defaultId: 0, cancelId: 0, signal,
          });
          if (result.response !== 1 || signal.aborted || !valid()) return false;
          active.device = device;
          return true;
        },
      }, cancel.signal);
      const phone = active.host;
      if (!valid() || phone.ended.aborted) {
        if (this.active === active) await this.stop();
        else await phone.stop();
        return;
      }
      if (selection.kind === 'remote') {
        const detach = this.remote.beforeBackendDisconnect(windowId, phone.stop);
        void phone.closed.then(detach);
      }
      phone.ended.addEventListener('abort', () => {
        if (this.active === active) {
          this.active = undefined;
          this.closing = phone.closed;
        }
      }, { once: true });
      const showing = dialog.showMessageBox(window, {
        type: 'info', title: 'Elevenex', message: 'Enter ' + phone.code + ' in your web browser',
        detail: settings.origin + '\n\nOpen this exact address in a web browser on your private network. Stop if you see a certificate warning.' +
          '\n\nThis code works once for two minutes. Keep it private. Return here to confirm access to ' + machine + '.',
        buttons: ['Cancel pairing'], cancelId: 0, signal: phone.waiting,
      });
      await showing;
      if (!phone.waiting.aborted && this.active === active) await this.stop();
    } catch (error) {
      const report = valid();
      if (this.active === active) await this.stop();
      if (report && !window.isDestroyed()) await dialog.showMessageBox(window, {
        type: 'warning', message: 'Could not start web browser pairing.', detail: failure(error, problem),
        buttons: ['OK'], defaultId: 0, cancelId: 0,
      });
    } finally {
      if (this.active === active && !active.host) await this.stop();
    }
  }
}
