import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, linkedSignal, signal, viewChild } from '@angular/core';
import type { ConnectAction, ConnectDevice, MachineState } from '@elevenex/shared';
import { ThemeService } from '../../shell/theme.service';
import type { Machine } from '../machine.models';
import { AutoHeightDirective, ButtonComponent, IconButtonComponent, IconComponent, ModalLayerComponent } from '../../ui';
import { MachineConnectionService } from './machine-connection.service';

type Review =
  | { readonly kind: 'sign-out' }
  | { readonly kind: 'enroll'; readonly machine: Machine }
  | { readonly kind: 'device'; readonly device: ConnectDevice };

/** Window-local review. A live directory refresh cannot change the identity being approved. */
@Component({
  selector: 'ex-connect-account',
  imports: [AutoHeightDirective, ButtonComponent, IconButtonComponent, IconComponent, ModalLayerComponent],
  templateUrl: './connect-account.component.html',
  styleUrl: './connect-account.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ConnectAccountComponent {
  private readonly connection = inject(MachineConnectionService);
  private readonly destroy = inject(DestroyRef);
  private readonly dialog = viewChild<ElementRef<HTMLElement>>('dialog');
  readonly active = signal(false);
  protected readonly from = signal<HTMLElement | null>(null);
  protected readonly state = computed(() => this.connection.state()?.connect);
  protected readonly theme = inject(ThemeService).theme;
  protected readonly provider = computed(() => this.state()?.account?.startsWith('github:') ? 'GitHub' : 'Google');
  protected readonly accountNumber = computed(() => this.state()?.account?.split(':')[1]);
  readonly sharing = computed(() => {
    const state = this.state();
    if (!state || (state.phase !== 'online' && state.phase !== 'offline')) return null;
    const device = state.devices.find(d => d.local && !d.pending);
    if (!device) return null;
    const mode = state.sharing ?? 'off';
    return {
      device, mode,
      action: { kind: 'set-sharing', id: device.id, enabled: mode === 'off' } as const,
      label: mode === 'off' ? 'Add this computer' : 'Stop sharing',
      disabled: this.busy() || (mode === 'off' && state.phase !== 'online'),
    };
  });
  // Keep presence updates from reordering rows. Requests stay above trusted machines.
  protected readonly devices = computed(() => {
    const devices = this.state()?.devices.filter(d => !d.local) ?? [];
    return [...devices.filter(d => d.pending), ...devices.filter(d => !d.pending)];
  });
  protected readonly duplicateNames = computed(() => {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const { name } of this.state()?.devices ?? []) {
      if (seen.has(name)) repeated.add(name);
      seen.add(name);
    }
    return repeated;
  });
  protected readonly server = computed(() => this.connection.state()?.hosts.find(host => host.id === this.state()?.enrollment?.id)?.name);
  protected readonly enrollingDevice = computed(() => {
    const state = this.state();
    return state?.devices.find(d => d.pending && !d.local && d.code === state.enrollment?.code);
  });
  protected readonly busy = signal(false);
  protected readonly failure = signal('');
  protected readonly review = linkedSignal<MachineState | null, Review | null>({
    source: this.connection.state,
    computation: (state, previous) => {
      const next = state?.connect, before = previous?.source?.connect;
      if (!state || !next || next.enrollment || next.account !== before?.account || next.phase !== before?.phase) return null;
      const review = previous?.value;
      if (!review || review.kind === 'sign-out') return review ?? null;
      if (review.kind === 'enroll') {
        const machine = review.machine;
        const connection = state.remoteMachines.find(row => row.hostId === machine.id)?.connection;
        const host = state.hosts.find(host => host.id === machine.id);
        return connection?.phase === 'ready' && connection.connectEnrollment && host && !host.connect
          && host.name === machine.name && host.host === machine.host && host.user === machine.user && host.port === machine.port ? review : null;
      }
      const target = review.device;
      const same = next.devices.some(device => !device.local && device.id === target.id && device.name === target.name
        && device.code === target.code && device.pending === target.pending);
      return same ? review : null;
    },
  });
  readonly requests = computed(() => {
    const state = this.state();
    return state?.phase === 'online' ? state.devices.filter(device => device.pending && !device.local).length : 0;
  });
  readonly trigger = computed(() => {
    const state = this.state();
    if (!state) return;
    if (state.enrollment) return { label: 'Adding server…', icon: 'server', primary: true };
    switch (state.phase) {
      case 'signed-out': return { label: 'Sign in', icon: 'peer', primary: true };
      case 'signing-in': return { label: 'Signing in…', icon: 'clock', primary: false };
      case 'pending': return { label: 'Verify access', icon: 'shield', primary: true };
      case 'offline': return { label: 'Account offline', icon: 'wifi', primary: false };
      case 'online': return this.requests()
        ? { label: 'Review access', icon: 'shield', primary: true }
        : { label: 'Account', icon: 'peer', primary: false };
    }
  });

  constructor() {
    afterRenderEffect(() => {
      if (!this.active()) return;
      this.state();
      this.review();
      this.busy();
      const dialog = this.dialog()?.nativeElement;
      // Changing steps or disabling an in-flight action can remove the focused
      // button. Leave other overlays and deliberate focus changes alone.
      if (dialog?.isConnected && document.activeElement === document.body && !dialog.closest('[inert]')) {
        (dialog.querySelector<HTMLElement>('[data-back]:enabled') ?? dialog).focus({ preventScroll: true });
      }
    });
  }

  show(from: EventTarget | null = null, server?: Machine): void {
    if (!this.state()) return;
    this.from.set(from instanceof HTMLElement ? from : null);
    this.inspect(server?.canEnroll ? { kind: 'enroll', machine: server } : null);
    this.active.set(true);
  }

  protected inspect(review: Review | null): void {
    this.failure.set('');
    this.review.set(review);
  }

  protected dismiss(): void {
    if (this.review() && !this.busy()) this.inspect(null);
    else this.active.set(false);
  }

  async changeSharing(action: Extract<ConnectAction, { kind: 'set-sharing' }>, origin: EventTarget | null): Promise<void> {
    if (!(origin instanceof HTMLElement)) return;
    const control = this.sharing();
    if (!control || control.disabled || action.id !== control.action.id || action.enabled !== control.action.enabled) return;
    const fromHome = !this.active();
    await this.run(action);
    if (!fromHome || this.destroy.destroyed || this.active()) return;
    // Failed keychain writes may sign this computer out, removing the Home
    // action itself. Still show the recovery message in the Account dialog.
    const failure = this.failure();
    if (failure || this.state()?.error) {
      this.show(origin.isConnected && !origin.closest('[inert]') ? origin : null);
      this.failure.set(failure);
    }
  }

  protected async run(action: ConnectAction): Promise<void> {
    if ((!this.active() && action.kind !== 'set-sharing') || this.busy()) return;
    const state = this.state();
    if (!state) return;
    if (action.kind === 'approve' || action.kind === 'revoke') {
      const review = this.review();
      const device = review?.kind === 'device' ? review.device : this.enrollingDevice();
      if (state.phase !== 'online' || !device || device.id !== action.id
        || device.code !== action.code || action.kind === 'approve' && !device.pending) return;
    }
    if (action.kind === 'enroll') {
      const review = this.review();
      if (review?.kind !== 'enroll' || review.machine.id !== action.id) return;
    }
    this.busy.set(true);
    this.failure.set('');
    try {
      await this.connection.connectAction(action);
    } catch {
      if (this.destroy.destroyed) return;
      if (action.kind === 'set-sharing') {
        if (action.id === this.sharing()?.device.id) this.failure.set('Couldn’t update sharing. Check your connection and try again.');
      } else if (action.kind === 'sign-out' && this.state()?.phase === 'signed-out') {
        this.failure.set('Sign-out could not be verified. Revoke this computer from a trusted machine and check the system keychain.');
      } else if (state.account === this.state()?.account && state.phase === this.state()?.phase) {
        this.failure.set('Check your connection and try again.');
      }
    } finally {
      if (!this.destroy.destroyed) this.busy.set(false);
    }
  }
}
