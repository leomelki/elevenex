import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { BackendClientState, BackendInfo, BackendResult } from '@elevenex/shared';
import type { BackendClientService } from '../../backend/backend-client.service';
import { createBackendApi } from '../../backend/http/api';
import { HttpClient } from '../../backend/http/client';
import { PHONE_DOCUMENT } from './connect-document';
import type { FilesRequest, FilesStatus } from './phone-gateway';
import { ConnectDevice } from './connect-device';
import { PhoneEngine } from './phone-engine';
import { PHONE_FETCH, PhoneGateway, PhoneRefusal, hasMachinePicker, type PhoneLease } from './phone-gateway';

type ConnectionPhase = 'opening' | 'pair' | 'confirm' | 'online' | 'offline' | 'logout' | 'ended';

/** Owned by the document. Only opening a fresh lease may be retried automatically. */
@Injectable()
export class PhoneConnection implements Pick<BackendClientService, 'state' | 'info'> {
  private readonly document = inject(DOCUMENT);
  private readonly window = this.document.defaultView!;
  private readonly launch = inject(PHONE_DOCUMENT, { optional: true }) ?? { kind: 'browser' } as const;
  readonly connect = this.launch.kind !== 'browser';
  private readonly gateway = new PhoneGateway(inject(PHONE_FETCH), this.launch);
  readonly device = this.launch.kind === 'connect' ? new ConnectDevice(this.gateway) : null;
  private readonly client = new HttpClient(this.gateway.transport((scope, issue) => this.lost(scope, issue)));
  readonly api = createBackendApi(this.client);
  readonly engine = new PhoneEngine(this.client, this.launch);
  private readonly current = signal<BackendClientState>({ revision: 0, scope: null });
  readonly state = this.current.asReadonly();
  private readonly selected = signal<PhoneLease | null>(null);
  readonly machine = this.selected.asReadonly();
  readonly canSave = computed(() => this.launch.kind === 'connect' && this.online() && this.machine()?.phoneExports === 1);
  readonly phase = signal<ConnectionPhase>('opening');
  readonly message = signal('');
  readonly online = computed(() => this.phase() === 'online' && !!this.state().scope);
  readonly nativePicker = hasMachinePicker(this.window.navigator.userAgent);
  readonly origin = this.connect ? '' : this.window.location.origin;
  private retiring?: string;
  private operation?: AbortController;
  private deadline?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private openedAt = 0;
  private hiddenAt = 0;
  private paused = false;
  private picker?: { scope: string; until: number; returned: boolean };
  private disposed = false;

  constructor() {
    if (this.launch.kind === 'invalid') {
      this.end('Open this workspace again from Machines.');
      inject(DestroyRef).onDestroy(() => this.client.dispose());
      return;
    }
    const visible = () => {
      if (this.phase() === 'ended') return;
      if (this.document.hidden) { this.hiddenAt = Date.now(); clearTimeout(this.retry); return; }
      // Short app switches resume the streams at their cursors. After a sleep,
      // renew before allowing writes, even on a network that still says online.
      const picker = this.picker;
      const returning = picker && !picker.returned && picker.scope === this.state().scope?.id && Date.now() < picker.until;
      if (picker) picker.returned = true;
      if (this.phase() === 'offline' || (!returning && this.online() && this.hiddenAt && Date.now() - this.hiddenAt > 60_000)) {
        this.release();
        void this.open();
      }
      this.hiddenAt = 0;
    };
    const away = () => {
      this.paused = true;
      this.cancel();
      this.release();
      if (this.retiring) {
        void this.gateway.close(this.retiring).catch(() => undefined);
        this.retiring = undefined;
      }
      if (this.phase() === 'ended') return;
      if (this.connect && this.phase() === 'logout') {
        this.end('Disconnection wasn’t confirmed. Check this workspace in Machines.');
        return;
      }
      if (this.phase() !== 'pair') this.phase.set('offline');
    };
    const back = () => {
      if (!this.paused) return;
      this.paused = false;
      void this.open();
    };
    const offline = () => {
      if (this.online() || this.phase() === 'opening') this.unavailable();
    };
    const online = () => { if (this.phase() === 'offline' && !this.document.hidden) void this.open(); };
    this.document.addEventListener('visibilitychange', visible);
    this.window.addEventListener('pagehide', away);
    this.window.addEventListener('pageshow', back);
    // WebView can report no network while the authenticated loopback host
    // is reachable. Only the host and its controller can confirm Connect access.
    if (this.launch.kind === 'browser') {
      this.window.addEventListener('offline', offline);
      this.window.addEventListener('online', online);
    }
    inject(DestroyRef).onDestroy(() => {
      this.disposed = true;
      this.document.removeEventListener('visibilitychange', visible);
      this.window.removeEventListener('pagehide', away);
      this.window.removeEventListener('pageshow', back);
      this.window.removeEventListener('offline', offline);
      this.window.removeEventListener('online', online);
      away();
      this.device?.dispose();
      this.client.dispose();
    });
    void this.open();
  }

  async info(): Promise<BackendResult<BackendInfo>> {
    const scope = this.state().scope;
    return scope ? this.api.backendInfo(scope.id) :
      { ok: false, error: { code: 'unavailable', message: 'Reconnect to the machine first.' } };
  }

  // Keep the original scope for one Files round trip. Native still owns
  // dismissal and revocation. Never reacquire a lost workspace for a save.
  filesPicker(scope: string): () => void {
    const picker = this.picker = { scope, until: Date.now() + 180_000, returned: false };
    return () => { if (this.picker === picker) this.picker = undefined; };
  }

  async files(scope: string, operation: FilesRequest): Promise<FilesStatus> {
    if (!this.canSave() || this.state().scope?.id !== scope) throw new Error('Workspace changed.');
    try {
      const status = await this.gateway.files(scope, operation);
      if (this.state().scope?.id !== scope) throw new Error('Workspace changed.');
      return status;
    } catch (issue) {
      if (issue instanceof PhoneRefusal && issue.status === 409) this.lost(scope, 'stale');
      throw issue;
    }
  }

  async open(): Promise<void> {
    if (this.disposed || this.paused || this.operation || this.online() || this.phase() === 'ended') return;
    if (this.browserOffline) { this.unavailable(); return; }
    this.phase.set('opening');
    const signal = this.begin(25_000);
    let restoring = !!this.device;
    try {
      if (this.device) await this.device.load(signal);
      signal.throwIfAborted();
      restoring = false;
      const lease = await this.gateway.open(signal);
      const current = this.finish(signal);
      if (!current || signal.aborted) {
        if (this.state().scope?.id !== lease.scope.id) void this.gateway.close(lease.scope.id).catch(() => undefined);
        if (current) this.unavailable();
        return;
      }
      const previous = this.machine(), environment = previous?.scope.environment;
      if (this.connect && previous && (previous.machineId !== lease.machineId || environment?.kind !== 'remote' ||
          lease.scope.environment.kind !== 'remote' || environment.hostId !== lease.scope.environment.hostId)) {
        void this.gateway.close(lease.scope.id).catch(() => undefined);
        this.end('The machine changed. Choose it again in Machines.');
        return;
      }
      this.selected.set(lease);
      this.openedAt = Date.now();
      this.select(lease.scope);
      this.phase.set('online');
      this.message.set('');
    } catch (issue) {
      if (!this.finish(signal)) return;
      if (this.connect && issue instanceof PhoneRefusal && [401, 403].includes(issue.status)) this.end();
      else if (restoring) {
        this.phase.set('offline');
        this.message.set('Couldn’t load your drafts and recent places. Try again or return to Machines.');
      } else if (issue instanceof PhoneRefusal && issue.status === 401) this.unpair('');
      else this.unavailable();
    }
  }

  async pair(code: string, name: string): Promise<void> {
    if (this.connect || this.phase() !== 'pair' || this.operation) return;
    this.phase.set('confirm');
    this.message.set('');
    const signal = this.begin(100_000);
    try {
      await this.gateway.pair(code, name, signal);
      if (this.finish(signal)) await this.open();
    } catch (issue) {
      if (!this.finish(signal)) return;
      const status = issue instanceof PhoneRefusal ? issue.status : 0;
      this.unpair(status === 429 ? 'Too many attempts. Wait a little before trying a new code.' :
        [400, 401, 403].includes(status) ? 'Pairing wasn’t confirmed. Check the code or start pairing again on the computer.' :
        'Pairing wasn’t confirmed. Check the computer before requesting a new code.');
    }
  }

  async logout(): Promise<boolean> {
    if (!this.online() || this.operation) return false;
    if (this.device) {
      const scope = this.state().scope;
      if (!await this.device.flush() || this.operation || !this.online() || this.state().scope !== scope) return false;
    }
    this.phase.set('logout');
    // Keep ownership across pagehide until logout actually retires the lease.
    this.retiring = this.state().scope?.id;
    this.select(null);
    const signal = this.begin(20_000);
    try {
      await this.gateway.logout(signal);
      if (!this.finish(signal)) return false;
      this.retiring = undefined;
    } catch (issue) {
      if (!this.finish(signal)) return false;
      const scope = this.retiring;
      this.retiring = undefined;
      if (!(issue instanceof PhoneRefusal && issue.status === 401)) {
        if (scope) void this.gateway.close(scope).catch(() => undefined);
        if (this.connect) {
          this.end('Disconnection wasn’t confirmed. Check this workspace in Machines.');
          return false;
        }
        this.phase.set('offline');
        this.message.set('Couldn’t confirm disconnection. Revoke this phone on the computer or reconnect to check.');
        return false;
      }
    }
    if (this.connect) this.end('Workspace disconnected. You’re still signed in.');
    else this.unpair('This phone is disconnected.');
    return true;
  }

  private select(scope: BackendClientState['scope']): void {
    this.client.select(scope);
    this.engine.select(scope?.id ?? null);
    this.current.update(({ revision }) => ({ revision: revision + 1, scope }));
  }

  private release(): void {
    const scope = this.state().scope;
    if (!scope) return;
    this.select(null);
    void this.gateway.close(scope.id).catch(() => undefined);
  }

  private lost(scope: string, issue: 'unpaired' | 'stale' | 'unavailable'): void {
    if (this.state().scope?.id !== scope || this.disposed) return;
    // Opening a lease does not prove its streams work. Cap a stale-open loop,
    // but give a stable connection a new quick retry on the next interruption.
    if (Date.now() - this.openedAt > 30_000) this.attempts = 0;
    if (issue === 'unpaired' && this.connect) this.end();
    else if (issue === 'unpaired') this.unpair('This phone needs to pair again.');
    else if (issue === 'stale') {
      this.select(null);
      if (++this.attempts > 2 || this.document.hidden) this.unavailable();
      else void this.open();
    } else this.unavailable();
  }

  private end(reason = 'Access ended. Choose a machine to continue.'): void {
    this.cancel();
    this.device?.dispose();
    this.select(null);
    this.selected.set(null);
    this.message.set(reason);
    this.phase.set('ended');
  }

  private unpair(reason: string): void {
    this.cancel();
    this.attempts = 0;
    this.select(null);
    this.selected.set(null);
    this.message.set(reason);
    this.phase.set('pair');
  }

  private get browserOffline(): boolean {
    return this.launch.kind === 'browser' && !this.window.navigator.onLine;
  }

  private unavailable(): void {
    this.cancel();
    this.release();
    this.phase.set('offline');
    this.message.set(this.connect ? 'Machine offline. Check your connection.' :
      'Can’t reach the computer. Check your connection and keep Elevenex open there.');
    if (this.connect && !this.machine()) return;
    if (this.document.hidden || this.browserOffline || this.paused || this.disposed) return;
    const wait = Math.min(30_000, 1_000 * 2 ** Math.min(this.attempts++, 5));
    this.retry = setTimeout(() => void this.open(), wait);
  }

  private begin(ms: number): AbortSignal {
    this.cancel();
    this.operation = new AbortController();
    const signal = this.operation.signal;
    this.deadline = setTimeout(() => this.operation?.abort(), ms);
    return signal;
  }

  private finish(signal: AbortSignal): boolean {
    if (this.operation?.signal !== signal || this.disposed) return false;
    clearTimeout(this.deadline);
    this.operation = undefined;
    return true;
  }

  private cancel(): void {
    clearTimeout(this.retry);
    clearTimeout(this.deadline);
    this.operation?.abort();
    this.operation = undefined;
  }
}
