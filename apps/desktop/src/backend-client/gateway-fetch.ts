import type { BackendLease } from './client';
import type { DesktopClientSession } from '@elevenex/shared';
import { APP_ORIGIN } from '../security';
import { traceSessionChatRequest } from './session-chat-request-debug';
import { backendOperationUrl, invalidResponse, readResponseJson } from './transport';

export interface GatewayRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly scope: string;
  readonly session: DesktopClientSession | null;
  readonly responseLimit: number;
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
function boundedStream(body: ReadableStream<Uint8Array>, limit: number | null, lease: BackendLease) {
  const reader = body.getReader();
  let bytes = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        lease.signal.throwIfAborted();
        if (done) {
          reader.releaseLock();
          controller.close();
          lease.release();
          return;
        }
        bytes += value.byteLength;
        if (limit !== null && bytes > limit) throw invalidResponse();
        controller.enqueue(value);
      } catch {
        reader.releaseLock();
        controller.error(invalidResponse());
        lease.release();
      }
    },
    cancel() { lease.release(); return reader.cancel().catch(() => undefined); },
  });
}

export async function forwardBackendRequest(
  request: Request,
  { method, path, scope, session, responseLimit, lease, uploadBytes }: GatewayRequest,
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
    const streamingEvents = method === 'GET' && request.headers.get('accept') === 'text/event-stream';
    const cursor = streamingEvents && request.headers.get('last-event-id');
    if (cursor && !/^[a-f0-9-]{36}:\d{1,12}:\d{1,12}$/.test(cursor))
      return new Response(null, { status: 400, headers });
    // The local native credential may create sessions. It must never accompany
    // session traffic. Only the SSH forward needs its separate transport key.
    const native = lease.endpoint.headers;
    // Keep local reads and live events free of compression overhead. Only
    // negotiate gzip over the remote hop, never forward renderer preferences.
    const compress = session && method === 'GET' && !streamingEvents &&
      lease.endpoint.environment.kind === 'remote';
    const access = session ? {
      ...(native['Authorization'] ? { Authorization: native['Authorization'] } : {}),
      Origin: APP_ORIGIN,
      'X-Elevenex-Client-Scope': scope,
      'X-Elevenex-Client-Token': session.token,
    } : native;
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
    if (session) url.pathname = '/api/client/v1/' + url.pathname.slice('/api/'.length);
    const response = await fetch(url, {
      method, body, signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: {
        ...access,
        'Accept-Encoding': compress ? 'gzip' : 'identity',
        Accept: streamingEvents ? 'text/event-stream' : 'application/json',
        ...(cursor ? { 'Last-Event-ID': cursor } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    const { status } = response;
    if (!response.ok) {
      trace?.finish('http', status);
      return await rejection(response, headers);
    }
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (streamingEvents) {
      if (!response.body || type !== 'text/event-stream') return Response.error();
      headers.set('Content-Type', type);
      // The portable reader caps every frame. Total stream length is unbounded.
      const reply = new Response(boundedStream(response.body, null, lease), { status, headers });
      streaming = true;
      return reply;
    }
    const finish = method === 'POST' && /^\/api\/desktop-workspace\/tasks\/([1-9]\d{0,15})\/finish$/.exec(path);
    // Only desktop lifecycle effects and opt-in diagnostics need decoded JSON.
    // All ordinary reads and writes pass through without a second parse.
    if (finish || trace) {
      const value = await readResponseJson(response, finish ? 768 * 1024 : responseLimit, trace?.countBytes);
      signal.throwIfAborted();
      if (finish && value && typeof value === 'object' &&
          'id' in value && value.id === Number(finish[1]) && 'state' in value && value.state === 'finished')
        taskFinished(Number(finish[1]));
      trace?.finish('ok', status, value);
      return Response.json(value, { status, headers });
    }
    if (!response.body || type !== 'application/json' ||
        Number(response.headers.get('content-length')) > responseLimit)
      return new Response(null, { status, headers });
    headers.set('Content-Type', type);
    const reply = new Response(boundedStream(response.body, responseLimit, lease), { status, headers });
    streaming = true;
    return reply;
  } catch {
    trace?.finish(signal.aborted ? 'aborted' : 'transport');
    return Response.error();
  } finally {
    if (!streaming) lease.release();
  }
}
