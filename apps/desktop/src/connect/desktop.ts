import { hostname } from 'node:os';
import type { ConnectAction, ConnectState, RemoteHost } from '@elevenex/shared';
import type { BackendManager } from '../backend/manager';
import type { ConnectOptions } from '../remote/bootstrap';
import { failure } from '../remote/failure';
import type { RemoteManager, RemoteManagerOptions } from '../remote/manager';
import { id, object, text } from '../remote/validation';
import { ConnectAccount } from './account';
import { enroll } from './enrollment';
import { openDesktop, serveDesktop } from './transport';
import { deviceStore } from './vault';

function validateAction(value: ConnectAction): void {
  if (!value || typeof value !== 'object') throw new Error('Invalid Connect action');
  switch (value.kind) {
    case 'sign-in':
      object(value, ['kind', 'provider']);
      if (value.provider !== 'google' && value.provider !== 'github') throw new Error('Invalid sign-in provider');
      return;
    case 'confirm': object(value, ['kind', 'code']); text(value.code, 19); return;
    case 'approve': case 'revoke': object(value, ['kind', 'id', 'code']); id(value.id); text(value.code, 19); return;
    case 'enroll': object(value, ['kind', 'id']); id(value.id); return;
    case 'cancel-enrollment': case 'sign-out': object(value, ['kind']); return;
    default: throw new Error('Invalid Connect action');
  }
}

export class ConnectDesktop {
  private readonly account: ConnectAccount;
  private enrollment?: { id: string; controller: AbortController; code?: string };
  private error?: string;
  private busy = false;

  constructor(private readonly remote: RemoteManager, private readonly options: RemoteManagerOptions,
    backend: BackendManager, path: string, private readonly open: (url: string) => Promise<void>) {
    this.account = new ConnectAccount({
      store: deviceStore(path), name: hostname().slice(0, 80).trim() || 'Computer', open,
      incoming: stream => serveDesktop(stream, backend),
      changed: state => {
        if (state.phase === 'signed-out') this.cancel();
        this.publish();
      },
    });
  }

  load() { return this.account.load(); }
  resume() { this.account.resume(); }
  dispose() { this.cancel(); this.account.dispose(); }

  snapshot(): ConnectState {
    const state = this.account.snapshot();
    const enrollment = this.enrollment;
    return { ...state, error: this.error ?? state.error, enrollment: enrollment && { id: enrollment.id, code: enrollment.code } };
  }

  private publish(): void {
    const hosts: RemoteHost[] = this.account.snapshot().devices.filter(device => !device.local && !device.pending).map(device => ({
      id: device.id, name: device.name, host: device.id + '.invalid', connect: { online: device.online },
    }));
    this.remote.updateDevices(hosts);
  }

  async connect({ host, signal, progress }: ConnectOptions) {
    try {
      const stream = await this.account.link(host.id, signal);
      progress('runtime');
      return await openDesktop(stream, signal);
    } catch {
      throw failure('transport', 'unavailable', 'Waiting for this computer to come online.', 'retry', true);
    }
  }

  async action(input: ConnectAction): Promise<void> {
    validateAction(input);
    this.error = undefined;
    if (input.kind === 'cancel-enrollment') { this.cancel(); this.publish(); return; }
    if (input.kind === 'enroll') return this.startEnrollment(input.id);
    if (this.busy) throw new Error('An account change is already in progress.');
    this.busy = true;
    try { await this.account.action(input); }
    catch {
      this.error = input.kind === 'sign-out' ? 'Check that this computer was removed on another device.' : 'The account change could not be verified. Check your connection.';
      this.publish();
    } finally { this.busy = false; }
  }

  private cancel(): void {
    this.enrollment?.controller.abort();
    this.enrollment = undefined;
  }

  private startEnrollment(id: string): void {
    const { phase, account } = this.account.snapshot();
    const host = this.remote.hosts().find(item => !item.connect && item.id === id);
    const status = this.remote.machineStatuses().find(item => item.hostId === id)?.connection;
    if (this.enrollment || phase !== 'online' || !account || !host || status?.phase !== 'ready' || !status.connectEnrollment)
      throw new Error('Connect to a Linux server first.');
    const controller = new AbortController();
    this.enrollment = { id, controller };
    this.publish();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]);
    void enroll(host, this.options, account, signal, this.open, code => {
      if (this.enrollment?.controller === controller) { this.enrollment.code = code; this.publish(); }
    }).then(deviceId => {
      return signal.aborted ? undefined : this.remote.linkDevice(host, deviceId);
    }).catch(() => {
      if (!controller.signal.aborted) this.error = 'Could not add the server. Check SSH key access, the Linux user service and the signed-in account.';
    }).finally(() => {
      if (this.enrollment?.controller === controller) { this.enrollment = undefined; this.publish(); }
    });
  }
}
