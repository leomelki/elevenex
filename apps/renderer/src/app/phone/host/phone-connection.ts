import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { BackendClientState, BackendInfo, BackendResult } from '@elevenex/shared';
import type { BackendClientService } from '../../backend/backend-client.service';
import { createBackendApi } from '../../backend/http/api';
import { HttpClient } from '../../backend/http/client';
import { PhoneEngine } from './phone-engine';
import { PHONE_FETCH, PhoneGateway, PhoneRefusal, hasMachinePicker, type PhoneLease } from './phone-gateway';

type ConnectionPhase = 'opening' | 'pair' | 'confirm' | 'online' | 'offline' | 'logout';

/** Owned by the document. Only opening a fresh lease may be retried automatically. */
@Injectable()
export class PhoneConnection implements Pick<BackendClientService, 'state' | 'info'> {
  private readonly document = inject(DOCUMENT);
  private readonly window = this.document.defaultView!;
  private readonly gateway = new PhoneGateway(inject(PHONE_FETCH));
  private readonly client = new HttpClient(this.gateway.transport((scope, issue) => this.lost(scope, issue)));
  readonly api = createBackendApi(this.client);
  readonly engine = new PhoneEngine(this.client);
  private readonly current = signal<BackendClientState>({ revision: 0, scope: null });
  readonly state = this.current.asReadonly();
  private readonly selected = signal<PhoneLease | null>(null);
  readonly machine = this.selected.asReadonly();
  readonly phase = signal<ConnectionPhase>('opening');
  readonly message = signal('');
  readonly online = computed(() => this.phase() === 'online' && !!this.state().scope);
  readonly nativePicker = hasMachinePicker(this.window.navigator.userAgent);
  readonly origin = this.window.location.origin;
  private operation?: AbortController;
  private deadline?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private openedAt = 0;
  private hiddenAt = 0;
  private paused = false;
  private disposed = false;

  constructor() {
    const visible = () => {
      if (this.document.hidden) { this.hiddenAt = Date.now(); clearTimeout(this.retry); return; }
      // Short app switches resume the streams at their cursors. After a sleep,
      // renew before allowing writes, even on a network that still says online.
      if (this.phase() === 'offline' || (this.online() && this.hiddenAt && Date.now() - this.hiddenAt > 60_000)) {
        this.release();
        void this.open();
      }
      this.hiddenAt = 0;
    };
    const away = () => {
      this.paused = true;
      this.cancel();
      this.release();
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
    this.window.addEventListener('offline', offline);
    this.window.addEventListener('online', online);
    inject(DestroyRef).onDestroy(() => {
      this.disposed = true;
      this.document.removeEventListener('visibilitychange', visible);
      this.window.removeEventListener('pagehide', away);
      this.window.removeEventListener('pageshow', back);
      this.window.removeEventListener('offline', offline);
      this.window.removeEventListener('online', online);
      away();
      this.client.dispose();
    });
    void this.open();
  }

  async info(): Promise<BackendResult<BackendInfo>> {
    const scope = this.state().scope;
    return scope ? this.api.backendInfo(scope.id) :
      { ok: false, error: { code: 'unavailable', message: 'Reconnect to the machine first.' } };
  }

  async open(): Promise<void> {
    if (this.disposed || this.paused || this.operation || this.online()) return;
    if (!this.window.navigator.onLine) { this.unavailable(); return; }
    this.phase.set('opening');
    const signal = this.begin(25_000);
    try {
      const lease = await this.gateway.open(signal);
      if (!this.finish(signal)) {
        void this.gateway.close(lease.scope.id).catch(() => undefined);
        return;
      }
      this.selected.set(lease);
      this.openedAt = Date.now();
      this.select(lease.scope);
      this.phase.set('online');
      this.message.set('');
    } catch (issue) {
      if (!this.finish(signal)) return;
      if (issue instanceof PhoneRefusal && issue.status === 401) this.unpair('');
      else this.unavailable();
    }
  }

  async pair(code: string, name: string): Promise<void> {
    if (this.phase() !== 'pair' || this.operation) return;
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
        status === 401 || status === 400 ? 'Pairing wasn’t confirmed. Check the code or start pairing again on the computer.' :
        status === 403 ? 'The computer declined the request. Start pairing again there.' :
        'Pairing wasn’t confirmed. Check the computer before requesting a new code.');
    }
  }

  async logout(): Promise<boolean> {
    if (!this.machine() || this.operation) return false;
    this.phase.set('logout');
    // Logout retires every document on this phone. Cancel our work immediately,
    // but do not race a separate close against removal of the session cookie.
    const scope = this.state().scope;
    this.select(null);
    const signal = this.begin(20_000);
    try {
      await this.gateway.logout(signal);
      if (!this.finish(signal)) return false;
    } catch (issue) {
      if (!this.finish(signal)) return false;
      if (!(issue instanceof PhoneRefusal && issue.status === 401)) {
        if (scope) void this.gateway.close(scope.id).catch(() => undefined);
        this.phase.set('offline');
        this.message.set('Couldn’t confirm disconnection. Revoke this phone on the computer or reconnect to check.');
        return false;
      }
    }
    this.unpair('This phone is disconnected.');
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
    if (issue === 'unpaired') this.unpair('This phone needs to pair again.');
    else if (issue === 'stale') {
      this.select(null);
      if (++this.attempts > 2 || this.document.hidden) this.unavailable();
      else void this.open();
    } else this.unavailable();
  }

  private unpair(reason: string): void {
    this.cancel();
    this.attempts = 0;
    this.select(null);
    this.selected.set(null);
    this.message.set(reason);
    this.phase.set('pair');
  }

  private unavailable(): void {
    this.cancel();
    this.release();
    this.phase.set('offline');
    this.message.set('Can’t reach the computer. Check your connection and keep Elevenex open there.');
    if (this.document.hidden || !this.window.navigator.onLine || this.paused || this.disposed) return;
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
