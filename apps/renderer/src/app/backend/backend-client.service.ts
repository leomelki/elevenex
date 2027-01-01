import { desktopTransport } from './http/desktop-transport';
import { createBackendApi } from './http/api';
import { HttpClient } from './http/client';
import { DestroyRef, Injectable, InjectionToken, inject, signal } from '@angular/core';
import type { BackendApi, BackendClientState, BackendInfo, BackendResult, ElevenexBridge } from '@elevenex/shared';

/** Override in renderer tests; production always uses the sandboxed preload. */
export const ELEVENEX_BRIDGE = new InjectionToken<ElevenexBridge>('Elevenex bridge', {
  providedIn: 'root', factory: () => window.elevenex,
});

const HTTP_CLIENT = new InjectionToken<HttpClient>('Scoped HTTP client', {
  providedIn: 'root',
  factory: () => new HttpClient(desktopTransport()),
});

export const BACKEND_API = new InjectionToken<BackendApi>('Backend HTTP API', {
  providedIn: 'root', factory: () => createBackendApi(inject(HTTP_CLIENT)),
});

/** One per Angular application/window. Feature stores own domain data and loading. */
@Injectable({ providedIn: 'root' })
export class BackendClientService {
  private readonly http = inject(HTTP_CLIENT);
  private readonly api = inject(BACKEND_API);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly current = signal<BackendClientState>({ revision: -1, scope: null });
  private interrupted?: string;
  private disposed = false;
  readonly state = this.current.asReadonly();

  /** Effects may see only the ready snapshot after a brief outage. Distinguish
   * that transition from a direct replacement of the selected backend. */
  get interruptedScope(): string | undefined { return this.interrupted; }

  constructor() {
    // Subscribe first. An event may overtake the initial invoke reply.
    const stop = this.bridge.onBackendClientChanged(state => this.accept(state));
    inject(DestroyRef).onDestroy(() => { this.disposed = true; stop(); this.http.dispose(); });
    void this.bridge.backendClientState().then(state => this.accept(state), () => {
      // A late bootstrap failure must not overwrite a newer lifecycle event.
      if (!this.disposed && this.current().revision < 0) this.current.set({ revision: 0, scope: null });
    });
  }

  async info(): Promise<BackendResult<BackendInfo>> {
    const scope = this.current().scope;
    if (this.disposed || !scope) return { ok: false, error: { code: 'unavailable', message: 'The selected backend is not ready.' } };
    let result: BackendResult<BackendInfo>;
    try { result = await this.api.backendInfo(scope.id); }
    catch { result = { ok: false, error: { code: 'transport', message: 'Backend connection failed.' } }; }
    if (this.disposed || this.current().scope?.id !== scope.id) {
      return { ok: false, error: { code: 'stale-scope', message: 'The backend changed. Refresh the selected view.' } };
    }
    if (result.ok && scope.backendSha && result.value.backendSha !== scope.backendSha)
      return { ok: false, error: { code: 'invalid-response', message: 'Backend returned an incompatible response.' } };
    return result;
  }

  private accept(state: BackendClientState): void {
    const previous = this.current();
    if (this.disposed || state.revision <= previous.revision) return;
    if (previous.scope) this.interrupted = state.scope ? undefined : previous.scope.id;
    this.http.select(state.scope);
    this.current.set(state);
  }
}
