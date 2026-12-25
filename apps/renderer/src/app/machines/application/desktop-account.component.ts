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
      let timer: ReturnType<typeof setTimeout> | undefined;
      const refresh = async () => {
        try {
          const devices = await this.connection.directory();
          if (!active) return;
          if (!devices) { this.linked.set(false); return; }
          const selected = this.workspace();
          if (selected && !devices.some(device => device.id === selected.machine.id)) this.leave();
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
            return retained.concat([...remaining.values()]);
          });
          this.loaded.set(true);
          this.offline.set(false);
        } catch {
          if (active) this.offline.set(true);
        }
        if (active) timer = setTimeout(refresh, 10000);
      };
      void refresh();
      onCleanup(() => { active = false; clearTimeout(timer); });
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
    if (this.signingIn()) void this.connection.access('cancel').catch(() => undefined);
  }

  async run(action: Action): Promise<void> {
    if (this.pending()) return;
    this.pending.set(action);
    this.error.set('');
    try {
      const state = await this.connection.access(action);
      if (state !== 'cancelled') this.linked.set(state !== 'off');
    } catch {
      this.error.set(this.signingIn() ? 'Couldn’t sign in. Try again.' : 'Account unavailable. Try again.');
    } finally {
      this.pending.set(null);
    }
  }
}
