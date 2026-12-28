import { BackendRequestError, invalidResponse } from '@elevenex/shared/backend-http';

export interface BackendEndpoint {
  readonly url: string;
  readonly version: string;
  readonly headers: Readonly<Record<string, string>>;
}
export { BackendRequestError, invalidResponse };

/** Main-owned operation paths only. Renderer requests never choose transport details. */
export function backendOperationUrl(endpoint: BackendEndpoint, path: string): URL {
  const origin = new URL(endpoint.url);
  if (
    origin.protocol !== 'http:' ||
    origin.hostname !== '127.0.0.1' ||
    !origin.port ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !path.startsWith('/api/')
  ) {
    throw new BackendRequestError({
      code: 'transport',
      message: 'Backend endpoint is unavailable.',
    });
  }
  return new URL(path, origin);
}

export async function requestBackendJson(
  endpoint: BackendEndpoint,
  operation: {
    readonly path: string;
    readonly method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    readonly body?: unknown;
    readonly limit?: number;
  },
  signal: AbortSignal,
): Promise<unknown> {
  const url = backendOperationUrl(endpoint, operation.path);
  const method = operation.method ?? 'GET';
  let response: Response | undefined;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...endpoint.headers,
        Accept: 'application/json',
        ...(operation.body === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
      },
      ...(operation.body === undefined
        ? {}
        : { body: JSON.stringify(operation.body) }),
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!response.ok) {
      const { code, message } = await refusal(response);
      throw new BackendRequestError({
        code: 'http', status: response.status, ...(code ? { reason: code } : {}),
        message: message ?? 'The engine could not do this. Try again.',
      });
    }
    return await readResponseJson(response, operation.limit ?? 256 * 1024);
  } finally {
    if (response?.body && !response.body.locked)
      await response.body.cancel().catch(() => undefined);
  }
}

/** The engine's code and its words for a person, and nothing else of its answer. */
export async function refusal(response: Response): Promise<{ readonly code?: string; readonly message?: string }> {
  try {
    const error = await readResponseJson(response, 8192);
    if (!error || typeof error !== 'object') return {};
    const code = 'code' in error && typeof error.code === 'string' && /^[a-z0-9_-]{1,80}$/.test(error.code) ? error.code : undefined;
    // eslint-disable-next-line no-control-regex -- A sentence has no terminal or text-direction controls.
    const message = 'message' in error && typeof error.message === 'string' && error.message && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(error.message)
      ? error.message.slice(0, 1000) : undefined;
    return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
  } catch {
    // An unusable error body must not turn a definite refusal into a retry.
    return {};
  }
}

export async function readResponseJson(
  response: Response,
  limit: number,
): Promise<unknown> {
  if (
    !response.headers
      .get('content-type')
      ?.split(';')[0]
      ?.trim()
      .toLowerCase()
      .endsWith('/json')
  )
    throw invalidResponse();
  const declared = response.headers.get('content-length');
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > limit)
  )
    throw invalidResponse();
  if (!response.body) throw invalidResponse();
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw invalidResponse();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalidResponse();
  }
}
