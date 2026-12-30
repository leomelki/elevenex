import type { DesktopClientSession, DesktopClientSessionRequest } from '@elevenex/shared';
import type { BackendClient, BackendLease } from './client';
import { backendOperationUrl, invalidResponse, readResponseJson, type BackendEndpoint } from './transport';

type Role = { readonly role: 'workspace' } | { readonly role: 'review'; readonly taskId: number };
const sessionsPath = '/api/desktop-client/sessions';
const lifetime = 15 * 60_000;
// A 180s commit needs a full request budget even when the renewal timer
// was suspended. Give renewal one additional network deadline to finish.
const minimumRemaining = 200_000;
const refreshAhead = 240_000;

interface WindowSession {
  readonly windowId: number;
  readonly request: DesktopClientSessionRequest;
  readonly lease: BackendLease;
  denied?: boolean;
  pending?: Promise<DesktopClientSession>;
  current?: DesktopClientSession;
  previous?: string;
  deadline?: number;
  timer?: NodeJS.Timeout;
}

async function exchange({ endpoint, signal }: BackendLease, request: DesktopClientSessionRequest) {
  const started = Date.now();
  const response = await fetch(backendOperationUrl(endpoint, sessionsPath), {
    method: 'POST',
    headers: { ...endpoint.headers, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    redirect: 'error', credentials: 'omit', cache: 'no-store',
  });
  try {
    if (response.status !== 200) throw invalidResponse();
    const value = await readResponseJson(response, 4096);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidResponse();
    return { value, started, date: response.headers.get('date') };
  } finally {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
  }
}

// Scope invalidation has already aborted its lease. Bound this final request
// independently and use the original endpoint even after switching machines.
async function revoke(endpoint: BackendEndpoint, token: string): Promise<void> {
  try {
    const response = await fetch(backendOperationUrl(endpoint, sessionsPath), {
      method: 'DELETE', headers: { ...endpoint.headers, 'X-Elevenex-Client-Token': token },
      signal: AbortSignal.timeout(5000), redirect: 'error', credentials: 'omit', cache: 'no-store',
    });
    await response.body?.cancel();
  } catch {
    // The forward may have closed already. Server-side expiry bounds orphaned sessions.
  }
}

/** One short-lived credential per window scope. The window never sees it. */
export class DesktopClientSessions {
  private readonly windows = new Map<number, WindowSession>();
  private disposed = false;

  constructor(
    private readonly client: BackendClient,
    private readonly role: (windowId: number, scopeId: string) => Role,
  ) {}

  async resolve(windowId: number, scopeId: string): Promise<DesktopClientSession> {
    if (this.disposed) throw invalidResponse();
    let entry = this.windows.get(windowId);
    // A stale caller must never disturb a newer grant.
    if (entry && entry.request.scopeId !== scopeId) throw invalidResponse();
    if (!entry) {
      const request: DesktopClientSessionRequest = { scopeId, ...this.role(windowId, scopeId) };
      const result = this.client.lease(windowId, scopeId, 'session');
      if (!result.ok) throw invalidResponse();
      const lease = result.value;
      const owner: WindowSession = { windowId, request, lease };
      this.windows.set(windowId, owner);
      lease.signal.addEventListener('abort', () => {
        this.windows.delete(windowId);
        clearTimeout(owner.timer);
        if (owner.current) void revoke(lease.endpoint, owner.current.token);
        if (owner.previous) void revoke(lease.endpoint, owner.previous);
      }, { once: true });
      entry = owner;
    }
    this.check(entry);
    if (entry.current && entry.deadline && Date.now() + minimumRemaining < entry.deadline) return entry.current;
    return this.renew(entry);
  }

  /** A rejected current credential ends this scope's authority. Responses
   * arriving late for an older grant must not revoke its replacement. */
  reject(windowId: number, scopeId: string, session: DesktopClientSession): void {
    const entry = this.windows.get(windowId);
    if (!entry || entry.request.scopeId !== scopeId || entry.current !== session) return;
    entry.denied = true;
    clearTimeout(entry.timer);
    entry.current = undefined;
    if (entry.previous) void revoke(entry.lease.endpoint, entry.previous);
    entry.previous = undefined;
    void revoke(entry.lease.endpoint, session.token);
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.windows.values()) entry.lease.release();
  }

  private check({ windowId, request, lease, denied }: WindowSession): void {
    // Keep the denial pinned until the window rotates the scope. A renewal
    // racing this check is discarded and its token revoked by issue().
    if (denied) throw invalidResponse();
    try {
      lease.signal.throwIfAborted();
      if (this.client.state(windowId).scope?.id !== request.scopeId) throw invalidResponse();
      const role = this.role(windowId, request.scopeId);
      if (role.role !== request.role ||
          (role.role === 'review' && request.role === 'review' && role.taskId !== request.taskId))
        throw invalidResponse();
    } catch {
      lease.release();
      throw invalidResponse();
    }
  }

  private renew(entry: WindowSession): Promise<DesktopClientSession> {
    return entry.pending ??= this.issue(entry).finally(() => { entry.pending = undefined; });
  }

  private async issue(entry: WindowSession): Promise<DesktopClientSession> {
    this.check(entry);
    const { value, date, started } = await exchange(entry.lease, entry.request);
    if (!('token' in value) || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token))
      throw invalidResponse();
    try {
      this.check(entry);
      if (!('expiresAt' in value) || typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)) throw invalidResponse();
      // The remote clock can differ. HTTP Date has one-second precision.
      const remaining = value.expiresAt - (date === null ? started : Date.parse(date));
      const deadline = started + Math.min(lifetime, remaining - 1000);
      if (!Number.isFinite(deadline) || remaining > lifetime + 1000 || deadline <= Date.now() + refreshAhead)
        throw invalidResponse();
      // Keep the old credential valid for reads already dispatched. With a
      // fifteen-minute lifetime, only one prior token overlaps a normal renewal.
      if (entry.previous) void revoke(entry.lease.endpoint, entry.previous);
      entry.previous = entry.current?.token;
      entry.current = { token: value.token, expiresAt: value.expiresAt };
      entry.deadline = deadline;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        // A failed refresh leaves the existing token usable outside the safety margin.
        // A later explicit request can acquire a new one. Never replay a read.
        void this.renew(entry).catch(() => undefined);
      }, deadline - Date.now() - refreshAhead);
      entry.timer.unref();
      return entry.current;
    } catch (error) {
      void revoke(entry.lease.endpoint, value.token);
      throw error;
    }
  }
}
