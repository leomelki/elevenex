import { ReadRetryBudget, requestDeadline } from './request-lifetime';
import type { BackendResult, BackendScope } from '@elevenex/shared';
import { BackendRequestError, type BackendEndpoint, type HttpTransport } from './transport';

/** The right to one live connection. It ends with its owner, the scope or the next of its kind. */
export interface StreamLease {
  readonly transport: HttpTransport;
  readonly scopeId: string;
  readonly remote: boolean;
  readonly signal: AbortSignal;
  close(): void;
}

interface Pending {
  readonly controller: AbortController;
  readonly result: Promise<BackendResult<unknown>>;
}

const stale = (): BackendResult<never> => ({
  ok: false, error: { code: 'stale-scope', message: 'The backend changed. Refresh the selected view.' },
});

type StreamKind = 'chat' | 'workspace';

/** One per document. Only identical reads share a promise, never commands. */
export class HttpClient {
  private scope: BackendScope | null = null;
  private readonly streams = new Map<StreamKind, AbortController>();
  private retries?: ReadRetryBudget;
  private readonly pending = new Map<string | symbol, Pending>();
  private disposed = false;

  constructor(private readonly transport: HttpTransport) {}

  select(scope: BackendScope | null): void {
    if (this.disposed || scope?.id === this.scope?.id) return;
    this.scope = scope;
    this.retries = scope?.environment.kind === 'remote' ? new ReadRetryBudget() : undefined;
    for (const stream of this.streams.values()) stream.abort();
    this.streams.clear();
    for (const { controller } of this.pending.values()) controller.abort();
    this.pending.clear();
  }

  dispose(): void {
    this.select(null);
    this.disposed = true;
  }

  /** One live subscription of each kind, independent of the bounded JSON request pool. */
  openStream(scopeId: string, kind: StreamKind): BackendResult<StreamLease> {
    if (this.scope?.id !== scopeId) return stale();
    this.streams.get(kind)?.abort();
    const controller = new AbortController();
    this.streams.set(kind, controller);
    return {
      ok: true,
      value: {
        scopeId,
        transport: this.transport,
        remote: this.scope.environment.kind === 'remote',
        signal: controller.signal,
        close: () => {
          if (this.streams.get(kind) === controller) this.streams.delete(kind);
          controller.abort();
        },
      },
    };
  }

  cancel(scopeId: string, key: string): void {
    if (this.scope?.id !== scopeId) return;
    for (const [id, pending] of this.pending) {
      if (typeof id === 'string' && (id === key || id.startsWith(key + ':'))) {
        this.pending.delete(id);
        pending.controller.abort();
      }
    }
  }

  execute<T>(
    scopeId: string,
    key: string | null,
    mutation: boolean,
    operation: (endpoint: BackendEndpoint, signal: AbortSignal) => Promise<T>,
    timeoutMs: number | null = 30_000,
  ): Promise<BackendResult<T>> {
    const scope = this.scope;
    if (!scope || scope.id !== scopeId) return Promise.resolve(stale());
    const identity = mutation || key === null ? Symbol() : key;
    const existing = this.pending.get(identity);
    // Domain keys include the operation and every input that determines its result type.
    if (existing) return existing.result as Promise<BackendResult<T>>;
    if (this.pending.size >= 64) return Promise.resolve({
      ok: false, error: { code: 'unavailable', message: 'Too many pending workspace requests. Try again shortly.' },
    });
    const controller = new AbortController();
    const retries = mutation ? undefined : this.retries;
    const deadline = requestDeadline(controller, timeoutMs, !!retries);
    const run = async (): Promise<BackendResult<T>> => {
      try {
        const value = await operation({
          transport: this.transport, scopeId, requestId: crypto.randomUUID(),
          retries, progress: deadline.progress,
        }, controller.signal);
        if (controller.signal.aborted) throw controller.signal.reason;
        return { ok: true, value };
      } catch (error) {
        const detail = error instanceof BackendRequestError ? error.detail : undefined;
        if (mutation && (detail?.code !== 'http' || detail.status === 408 || (detail.status ?? 500) >= 500))
          return { ok: false, error: { code: 'outcome-unknown', message: 'The operation may have completed. Refresh the workspace before trying again.' } };
        if (controller.signal.aborted)
          return { ok: false, error: { code: 'timeout', message: 'Backend request timed out.' } };
        return { ok: false, error: detail ?? { code: 'transport', message: 'Backend connection failed.' } };
      }
    };
    const result = run().then(reply => this.scope === scope ? reply : stale()).finally(() => {
      deadline.dispose();
      if (this.pending.get(identity)?.controller === controller) this.pending.delete(identity);
    });
    this.pending.set(identity, { controller, result });
    return result;
  }
}
