import type { BackendLease } from './client';
import type { BackendRoute } from './routes';
import { traceSessionChatRequest } from './session-chat-request-debug';
import { backendOperationUrl, invalidResponse, readResponseJson } from './transport';

export interface GatewayRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly route: BackendRoute;
  readonly lease: BackendLease;
  readonly uploadBytes: number;
}

/** Never expose an engine's diagnostics, cookies, redirect location or headers. */
async function rejection(response: Response, headers: Headers): Promise<Response> {
  const { status } = response;
  if (status === 409) {
    try {
      const error = await readResponseJson(response, 4096);
      if (error && typeof error === 'object' && 'code' in error &&
          typeof error.code === 'string' && /^[a-z0-9_-]{1,80}$/.test(error.code)) {
        return Response.json({ code: error.code }, { status, headers });
      }
    } catch {
      // An unusable error body must not change a definite rejection into a retry.
    }
  }
  return new Response(null, { status, headers });
}

/** Retain the lease through consumption, and cap decoded bytes even for
 * compressed and chunked responses. Let Chromium apply backpressure. */
function boundedStream(body: ReadableStream<Uint8Array>, limit: number, lease: BackendLease) {
  const reader = body.getReader();
  let bytes = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        lease.signal.throwIfAborted();
        if (done) {
          controller.close();
          lease.release();
          return;
        }
        bytes += value.byteLength;
        if (bytes > limit) throw invalidResponse();
        controller.enqueue(value);
      } catch {
        controller.error(invalidResponse());
        lease.release();
      }
    },
    cancel() { lease.release(); },
  });
}

export async function forwardBackendRequest(
  request: Request,
  { method, path, route, lease, uploadBytes }: GatewayRequest,
  shellOrigin: string,
  taskFinished: (taskId: number) => void,
): Promise<Response> {
  const signal = AbortSignal.any([request.signal, lease.signal]);
  const headers = new Headers({
    'Access-Control-Allow-Origin': shellOrigin,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  let trace: ReturnType<typeof traceSessionChatRequest>;
  let streaming = false;
  try {
    const url = backendOperationUrl(lease.endpoint, path);
    let body: ArrayBuffer | undefined;
    if (!!request.body !== (uploadBytes > 0)) return new Response(null, { status: 400, headers });
    if (request.body) {
      if (request.headers.get('content-type') !== 'application/json')
        return new Response(null, { status: 415, headers });
      body = await request.arrayBuffer();
      if (body.byteLength !== uploadBytes) return new Response(null, { status: 400, headers });
    }
    signal.throwIfAborted();
    trace = traceSessionChatRequest(method, url);
    const response = await fetch(url, {
      method, body, signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: {
        ...lease.endpoint.headers,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    const { status } = response;
    if (!response.ok) {
      trace?.finish('http', status);
      return await rejection(response, headers);
    }
    // Only desktop lifecycle effects and opt-in diagnostics need decoded JSON.
    // All ordinary reads and writes pass through without a second parse.
    if (route.finishTaskId !== undefined || trace) {
      const value = await readResponseJson(response, route.responseLimit, trace?.countBytes);
      signal.throwIfAborted();
      if (route.finishTaskId !== undefined && value && typeof value === 'object' &&
          'id' in value && value.id === route.finishTaskId && 'state' in value && value.state === 'finished')
        taskFinished(route.finishTaskId);
      trace?.finish('ok', status, value);
      return Response.json(value, { status, headers });
    }
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.body || type !== 'application/json' ||
        Number(response.headers.get('content-length')) > route.responseLimit)
      return new Response(null, { status, headers });
    headers.set('Content-Type', type);
    const reply = new Response(boundedStream(response.body, route.responseLimit, lease), { status, headers });
    streaming = true;
    return reply;
  } catch {
    trace?.finish(signal.aborted ? 'aborted' : 'transport');
    return Response.error();
  } finally {
    if (!streaming) lease.release();
  }
}
