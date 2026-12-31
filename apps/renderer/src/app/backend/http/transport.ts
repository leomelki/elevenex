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
  /** A web host can return an empty prefix for routes of its own origin. */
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
    // An engine deadline already spent most of this request's budget.
    // Retrying the whole scan would hide the original error behind a timeout.
    if (error instanceof BackendRequestError && error.detail.status === 504 &&
        ['git-timeout', 'still-running'].includes(error.detail.reason ?? '')) throw error;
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
    if (!response.ok) throw await rejection(response);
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

/** The engine says why in words for people. Without them, the status has to do. */
async function rejection(response: Response): Promise<BackendRequestError> {
  const { status } = response;
  const reply = await readJson(response, 4096).catch(() => null);
  const field = (name: string, most: number) => {
    const value = reply && typeof reply === 'object' && name in reply ? (reply as Record<string, unknown>)[name] : undefined;
    return typeof value === 'string' && value.length > 0 && value.length <= most ? value : undefined;
  };
  const reason = field('code', 80);
  const message = field('message', 1000) ?? (status === 404 ? 'The selected resource no longer exists.'
    : status === 409 ? 'The workspace has changed in the meantime. Look again before you repeat this.'
    : 'Elevenex could not do that. Try again.');
  return new BackendRequestError({ code: 'http', status, message, ...(reason ? { reason } : {}) });
}

export async function readJson(response: Response, limit: number, measured?: (size: number) => void, progress?: () => void): Promise<unknown> {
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
