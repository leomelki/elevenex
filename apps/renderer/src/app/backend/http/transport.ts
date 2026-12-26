import { waitToRetry, type ReadRetryBudget } from './request-lifetime';
import type { BackendClientError } from '@elevenex/shared';
import { BackendRequestError, invalidResponse } from '@elevenex/shared/backend-http';

export { BackendRequestError, invalidResponse };

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface RequestSample {
  readonly id: string;
  readonly method: Method;
  readonly route: string;
  readonly status?: number;
  readonly bytes: number;
  readonly elapsedMs: number;
  readonly outcome: 'ok' | 'aborted' | BackendClientError['code'];
}

export interface HttpTransport {
  /** A web host can return an empty prefix for same-origin Nest routes. */
  baseUrl(scopeId: string, requestId: string): string;
  fetch: typeof fetch;
  observe?(sample: RequestSample): void;
}

export interface BackendEndpoint {
  readonly transport: HttpTransport;
  readonly scopeId: string;
  readonly requestId: string;
  readonly retries?: ReadRetryBudget;
  readonly progress?: () => void;
}

interface Operation {
  readonly path: string;
  readonly method?: Method;
  readonly body?: unknown;
  readonly limit?: number;
  readonly conflictMessages?: Readonly<Record<string, string>>;
}

export async function requestBackendJson(
  endpoint: BackendEndpoint,
  operation: Operation,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    return await attemptJson(endpoint, operation, signal);
  } catch (error) {
    // Only retry an interrupted read or temporary gateway failure. Never retry
    // POST previews, commands, malformed replies, rejected grants or rate limits.
    const transient = error instanceof TypeError ||
      (error instanceof BackendRequestError && error.detail.code === 'http' &&
        [502, 503, 504].includes(error.detail.status ?? 0));
    if (!transient || signal.aborted || (operation.method ?? 'GET') !== 'GET' ||
        !endpoint.retries?.take()) throw error;
    await waitToRetry(signal);
    signal.throwIfAborted();
    return attemptJson({ ...endpoint, requestId: crypto.randomUUID() }, operation, signal);
  }
}

async function attemptJson(
  { transport, scopeId, requestId, progress }: BackendEndpoint,
  operation: Operation,
  signal: AbortSignal,
): Promise<unknown> {
  const method = operation.method ?? 'GET';
  const start = performance.now();
  let response: Response | undefined;
  let outcome: RequestSample['outcome'] = 'ok';
  let bytes = 0;
  try {
    const url = transport.baseUrl(scopeId, requestId) + operation.path;
    response = await transport.fetch(url, {
      method, signal, credentials: 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/json', ...(operation.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: JSON.stringify(operation.body),
    });
    if (!response.ok) throw await rejection(response, operation.conflictMessages);
    return await readJson(response, operation.limit ?? 256 * 1024, size => { bytes = size; }, progress);
  } catch (error) {
    outcome = signal.aborted ? 'aborted' : error instanceof BackendRequestError ? error.detail.code : 'transport';
    throw error;
  } finally {
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
    // URLs, keys and bodies can contain paths, prompts, cursors and search terms.
    try {
      if (transport.observe) {
        const route = operation.path.split('?', 1)[0]!
          .replace(/\/delivery\/[^/]+$/, '/delivery/:id')
          .replace(/\/\d+(?=\/|$)/g, '/:id');
        transport.observe({ id: requestId, method, route, status: response?.status, bytes, outcome, elapsedMs: performance.now() - start });
      }
    } catch { /* Diagnostics cannot change a mutation result. */ }
  }
}

async function rejection(response: Response, conflicts?: Operation['conflictMessages']): Promise<BackendRequestError> {
  const status = response.status;
  let message = status === 404 ? 'The selected resource no longer exists.' : 'Backend request failed.';
  if (status === 409) {
    message = 'The operation conflicts with the current workspace state.';
    if (conflicts) {
      const error = await readJson(response, 4096).catch(() => null);
      if (error && typeof error === 'object' && 'code' in error &&
          typeof error.code === 'string' && Object.hasOwn(conflicts, error.code))
        message = conflicts[error.code] ?? message;
    }
  }
  return new BackendRequestError({ code: 'http', status, message });
}

async function readJson(response: Response, limit: number, measured?: (size: number) => void, progress?: () => void): Promise<unknown> {
  const declared = response.headers.get('content-length');
  if (!response.body || !response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase().endsWith('/json')
      || (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit))) throw invalidResponse();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw invalidResponse();
      if (value.byteLength > 0) progress?.();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
    measured?.(size);
  }
  try { return JSON.parse(text + decoder.decode()); }
  catch { throw invalidResponse(); }
}
