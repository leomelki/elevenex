import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, model, signal } from '@angular/core';
import type { WorkspaceLink } from '../../../connect/workspace.component';
import type { AccountMachine } from '@elevenex/shared';
import { ButtonComponent, IconButtonComponent, IconComponent, ModalLayerComponent, ProgressLineComponent } from '../../ui';
import type { AccountDirectory } from '../machine.models';
import { MachineConnectionService } from './machine-connection.service';

type Action = 'status' | 'disable' | 'google' | 'github';

@Component({
  selector: 'ex-desktop-account',
  imports: [ButtonComponent, IconButtonComponent, IconComponent, ModalLayerComponent, ProgressLineComponent],
  templateUrl: './desktop-account.component.html',
  styleUrl: './desktop-account.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DesktopAccountComponent {
  private readonly connection = inject(MachineConnectionService);
  private readonly destroy = inject(DestroyRef);
  readonly workspace = signal<{machine: AccountMachine; link: WorkspaceLink} | null>(null);
  readonly homeVisible = input(false);
  readonly visible = input(true);
  readonly open = model(false);
  readonly origin = signal<HTMLElement | null>(null);
  readonly linked = signal(false);
  readonly label = computed(() => this.linked() ? 'Account' : 'Sign in');
  readonly devices = signal<readonly AccountMachine[]>([]);
  readonly pending = signal<Action | null>(null);
  readonly signingIn = computed(() => this.pending() === 'google' || this.pending() === 'github');
  protected readonly copyState = signal<'hidden' | 'ready' | 'copying' | 'copied' | 'failed'>('hidden');
  private copyTimer?: ReturnType<typeof setTimeout>;
  private copyRequest?: Promise<void>;
  readonly error = signal('');
  readonly offline = signal(false);
  private readonly loaded = signal(false);
  private readonly opening = signal<string | null>(null);
  private readonly launchError = signal('');
  readonly directory = computed<AccountDirectory | null>(() => this.linked() ? {
    devices: this.devices().filter(device => !device.current),
    state: this.offline() ? 'offline' : this.loaded() ? 'ready' : 'loading',
    opening: this.opening(),
    error: this.launchError(),
  } : null);

  constructor() {
    void this.run('status');
    const onFocus = () => void this.run('status');
    window.addEventListener('focus', onFocus);
    this.destroy.onDestroy(() => window.removeEventListener('focus', onFocus));
    this.destroy.onDestroy(() => { this.cancelLogin(); this.leave(); });
    effect(onCleanup => {
      if (!this.linked()) {
        this.leave();
        this.devices.set([]);
        this.loaded.set(false);
        this.offline.set(false);
        this.launchError.set('');
        return;
      }
      if (!this.visible() || !(this.homeVisible() || this.open())) return;
      let active = true;
      let reading = false;
      let failures = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const refresh = async () => {
        if (reading || !active) return;
        clearTimeout(timer);
        reading = true;
        try {
          const devices = await this.connection.directory();
          if (!active) return;
          if (!devices) { this.linked.set(false); return; }
          const selected = this.workspace();
          if (selected && !devices.some(device => device.id === selected.machine.id)) this.leave();
          failures = 0;
          // Append new registrations; presence and server ordering never move existing rows.
          this.devices.update(previous => {
            const remaining = new Map(devices.map(device => [device.id, device]));
            const retained: AccountMachine[] = [];
            for (const old of previous) {
              const next = remaining.get(old.id);
              if (!next) continue;
              retained.push(next);
              remaining.delete(old.id);
            }
            const ordered = retained.concat([...remaining.values()]);
            return ordered.length === previous.length && ordered.every((device, index) => {
              const old = previous[index];
              return old && old.id === device.id && old.online === device.online && old.name === device.name &&
                old.kind === device.kind && old.current === device.current;
            }) ? previous : ordered;
          });
          this.loaded.set(true);
          this.offline.set(false);
        } catch {
          if (active) this.offline.set(true);
          failures++;
        } finally { reading = false; }
        // Refresh presence quickly on Home, more slowly behind an active workspace.
        const interval = failures ? Math.min(8000, 500 * 2 ** Math.min(failures - 1, 4))
          : this.workspace() && !this.open() ? 20000 : 5000;
        if (active) timer = setTimeout(refresh, interval * (0.9 + Math.random() * 0.2));
      };
      const online = () => { failures = 0; void refresh(); };
      window.addEventListener('online', online);
      void refresh();
      onCleanup(() => {
        active = false;
        clearTimeout(timer);
        window.removeEventListener('online', online);
      });
    });
  }

  show(trigger: EventTarget | null): void {
    if (!(trigger instanceof HTMLElement)) return;
    this.origin.set(trigger);
    this.error.set('');
    this.open.set(true);
    void this.run('status');
  }

  async launch(id: string): Promise<void> {
    const directory = this.directory();
    if (directory?.state !== 'ready' || directory.opening) return;
    const machine = directory.devices.find(device=>device.id===id);
    if(!machine?.online || this.workspace()) return;
    this.opening.set(id);
    this.launchError.set('');
    try {
      const link = await this.connection.openAccountMachine(id);
      if(this.destroy.destroyed || !this.linked() || !this.homeVisible()){link.close();return;}
      this.workspace.set({machine,link});
    } catch {
      this.launchError.set('Could not open this machine. Try again.');
    } finally { this.opening.set(null); }
  }

  leave(): void {
    this.workspace()?.link.close();
    this.workspace.set(null);
  }

  close(): void {
    this.open.set(false);
    this.cancelLogin();
  }

  private cancelLogin(): void {
    this.resetCopy();
    if (this.signingIn()) void this.connection.access('cancel').catch(() => undefined);
  }

  private resetCopy(): void {
    clearTimeout(this.copyTimer);
    this.copyRequest = undefined;
    this.copyState.set('hidden');
  }

  protected async copyLink(): Promise<void> {
    if (this.copyState() !== 'ready' && this.copyState() !== 'failed') return;
    this.copyState.set('copying');
    const request = this.copyRequest = this.connection.copySignInLink();
    try {
      await request;
      if (this.copyRequest !== request) return;
      this.copyState.set('copied');
      this.copyTimer = setTimeout(() => this.copyState.set('ready'), 2000);
    } catch {
      if (this.copyRequest === request) this.copyState.set('failed');
    }
  }

  async run(action: Action): Promise<void> {
    if (this.pending()) return;
    this.pending.set(action);
    this.error.set('');
    if (this.signingIn()) {
      this.copyTimer = setTimeout(() => this.copyState.set('ready'), 3000);
    }
    try {
      const state = await this.connection.access(action);
      if (state !== 'cancelled') this.linked.set(state !== 'off');
    } catch {
      this.error.set(this.signingIn() ? 'Couldn’t sign in. Try again.' : 'Account unavailable. Try again.');
    } finally {
      this.resetCopy();
      this.pending.set(null);
    }
  }
}
