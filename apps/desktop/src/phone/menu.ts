import { BrowserWindow, dialog, type MenuItemConstructorOptions } from 'electron';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { BackendClient } from '../backend-client/client';
import type { TrustedSender } from '../ipc';
import type { MachinePreferences } from '../machines/preferences';
import type { RemoteManager } from '../remote/manager';
import { readPhoneSettings } from './config';
import { startPhoneHost, type PhoneHost } from './server';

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

const authority = 'The phone can read conversations and files, edit projects, use Git, control apps and browsers, and run commands and agents as you.';

/** Only the native menu can offer access. No renderer or deep link can start
 * a listener, supply a machine, present a code or answer either question. */
export class PhoneMenu {
  private readonly workspaces = new WeakSet<BrowserWindow>();
  private last?: BrowserWindow;
  private active?: Pairing;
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
      { label: 'Pair Phone…', accelerator: 'CmdOrCtrl+Alt+P', click: () => { void this.pair().catch(() => this.stop()); } },
      { label: 'Stop Phone Access and Revoke…', accelerator: 'CmdOrCtrl+Alt+Shift+P',
        click: () => { void this.askStop().catch(() => undefined); } },
    ];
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
      await dialog.showMessageBox({ type: 'info', message: 'Phone access is off.', buttons: ['OK'] });
      return;
    }
    const result = await dialog.showMessageBox(active.window, {
      type: 'question', message: 'Stop phone access to ' + active.machine + '?',
      detail: (active.device ? 'Revoke access for “' + active.device + '” and end terminals it opened.' : 'Cancel pairing and close the phone connection.') +
        ' Work already submitted can continue on the machine.',
      buttons: ['Cancel', 'Stop and revoke'], defaultId: 0, cancelId: 0, signal: active.host?.ended ?? active.cancel.signal,
    });
    if (result.response === 1 && this.active === active) await this.stop();
  }

  private async pair(): Promise<void> {
    if (this.active) { await this.askStop(); return; }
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
      await dialog.showMessageBox(window, { message: 'Choose a machine and wait for it to connect before pairing.', buttons: ['OK'] });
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
    const file = join(this.profile, 'phone-host.json');
    let problem = 'Set up an exact HTTPS origin, certificate and private key in\n' + file +
      '\n\nSee docs/phone-host.md for the settings and private network requirements.';
    try {
      await this.closing;
      const settings = await readPhoneSettings(file);
      if (!valid()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      const offer = await dialog.showMessageBox(window, {
        type: 'warning', title: 'Elevenex', message: 'Pair a phone with ' + machine + '?',
        detail: authority + '\n\nStart a private HTTPS listener on ' + settings.listen + ' port ' + settings.port +
          ' for ' + settings.origin + '. Only continue if you control this origin. You will confirm the phone before it gets access.',
        buttons: ['Cancel', 'Start pairing'], defaultId: 0, cancelId: 0, signal: cancel.signal,
      });
      if (offer.response !== 1 || !valid()) return;
      problem = 'Check that the machine is ready, the phone app is installed and the configured address and port are available.';
      active.host = await startPhoneHost(settings, join(__dirname, '../../phone'), {
        client: this.client, windowId, scopeId: scope.id, name,
        taskFinished: task => this.finished(windowId, scope.id, task),
        confirm: async (device, signal) => {
          await showing;
          if (!valid() || signal.aborted) return false;
          const result = await dialog.showMessageBox(window, {
            type: 'warning', title: 'Elevenex', message: 'Allow “' + device + '” to control ' + machine + '?',
            detail: 'Only allow the phone on which you just entered the code at ' + settings.origin +
              '. The phone supplied its name.\n\n' + authority +
              '\n\nAccess ends within eight hours, on machine change or when you close this window. Stop and revoke it from File or the tray.',
            buttons: ['Deny', 'Allow access'], defaultId: 0, cancelId: 0, signal,
          });
          if (result.response !== 1 || signal.aborted || !valid()) return false;
          active.device = device;
          return true;
        },
      }, cancel.signal);
      const phone = active.host;
      if (!valid() || phone.ended.aborted) { await phone.stop(); return; }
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
        type: 'info', title: 'Elevenex', message: 'Enter ' + phone.code + ' on your phone',
        detail: 'Open ' + settings.origin + ' on your phone. Check that the address matches and there is no certificate warning.' +
          '\n\nThis code works once for two minutes. Keep it private. Return here to confirm access to ' + machine + '.',
        buttons: ['Cancel pairing'], cancelId: 0, signal: phone.waiting,
      });
      await showing;
      if (!phone.waiting.aborted && this.active === active) await this.stop();
    } catch {
      const report = valid();
      if (this.active === active) await this.stop();
      if (report && !window.isDestroyed()) await dialog.showMessageBox(window, {
        type: 'warning', message: 'Could not start phone pairing.', detail: problem, buttons: ['OK'],
      });
    } finally {
      if (this.active === active && !active.host) await this.stop();
    }
  }
}
