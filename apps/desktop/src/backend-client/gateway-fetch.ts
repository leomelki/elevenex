import type { BackendLease } from './client';
import type { DesktopClientSession } from '@elevenex/shared';
import { APP_ORIGIN } from '../security';
import { backendOperationUrl, invalidResponse, readResponseJson, refusal } from './transport';

export interface GatewayRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly scope: string;
  readonly session: DesktopClientSession;
  readonly responseLimit: number;
  readonly lease: BackendLease;
  readonly uploadBytes: number;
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

function closingTeam(body: ArrayBuffer): { task: number; members: Set<number> } | null {
  // Inspect only small close requests. No other lead command retires a browser.
  if (body.byteLength > 16 * 1024) return null;
  const request: unknown = JSON.parse(new TextDecoder().decode(body));
  if (!request || typeof request !== 'object' || !('task' in request) || typeof request.task !== 'number' ||
      !Number.isSafeInteger(request.task) || request.task <= 0 || !('command' in request)) return null;
  const command = request.command;
  if (!command || typeof command !== 'object' || !('action' in command) || command.action !== 'close' ||
      !('children' in command) || !Array.isArray(command.children) || command.children.length > 64 ||
      !command.children.every(id => Number.isSafeInteger(id) && id > 0)) return null;
  return { task: request.task, members: new Set([request.task, ...command.children]) };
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
  let streaming = false;
  try {
    const url = backendOperationUrl(lease.endpoint, path);
    const streamingEvents = method === 'GET' && request.headers.get('accept') === 'text/event-stream';
    const cursor = streamingEvents && request.headers.get('last-event-id');
    if (cursor && !/^[\w:.-]{1,128}$/.test(cursor))
      return new Response(null, { status: 400, headers });
    // The engine's key may create sessions. It must never accompany session
    // traffic. Only the SSH forward needs its separate transport key.
    const forward = lease.endpoint.headers['Authorization'];
    // Only negotiate gzip over the remote hop. The engine flushes SSE per frame.
    const compress = method === 'GET' && lease.endpoint.environment.kind === 'remote';
    let body: ArrayBuffer | undefined;
    if (!!request.body !== (uploadBytes > 0)) return new Response(null, { status: 400, headers });
    if (request.body) {
      if (request.headers.get('content-type') !== 'application/json')
        return new Response(null, { status: 415, headers });
      body = await request.arrayBuffer();
      if (body.byteLength !== uploadBytes) return new Response(null, { status: 400, headers });
    }
    signal.throwIfAborted();
    url.pathname = '/api/client/v1/' + url.pathname.slice('/api/'.length);
    const response = await fetch(url, {
      method, body, signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: {
        ...(forward ? { Authorization: forward } : {}),
        Origin: APP_ORIGIN,
        'X-Elevenex-Client-Scope': scope,
        'X-Elevenex-Client-Token': session.token,
        'Accept-Encoding': compress ? 'gzip' : 'identity',
        Accept: streamingEvents ? 'text/event-stream' : 'application/json',
        ...(cursor ? { 'Last-Event-ID': cursor } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    const { status } = response;
    if (!response.ok) {
      // No headers, cookies, redirect location or further fields. The engine
      // leaves out the words for windows that may not see what they can name.
      const reason = await refusal(response);
      return reason.code || reason.message ? Response.json(reason, { status, headers }) : new Response(null, { status, headers });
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
    const team = method === 'POST' && path === '/api/desktop-workspace/leads' && body && closingTeam(body);
    if (team) {
      const value = await readResponseJson(response, 16 * 1024);
      signal.throwIfAborted();
      if (!value || typeof value !== 'object' || !('task' in value) || value.task !== team.task ||
          !('closedTasks' in value) || !Array.isArray(value.closedTasks) || value.closedTasks.length > 65 ||
          !value.closedTasks.includes(team.task) || !value.closedTasks.every(id => team.members.has(id)))
        return Response.error();
      for (const id of new Set<number>(value.closedTasks)) taskFinished(id);
      return Response.json(value, { status, headers });
    }
    // Closing a task also closes its browser here. Everything else passes through unread.
    if (finish) {
      const value = await readResponseJson(response, 768 * 1024);
      signal.throwIfAborted();
      if (value && typeof value === 'object' &&
          'id' in value && value.id === Number(finish[1]) && 'state' in value && value.state === 'finished')
        taskFinished(Number(finish[1]));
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
    return Response.error();
  } finally {
    if (!streaming) lease.release();
  }
}
