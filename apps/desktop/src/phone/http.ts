import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SESSION_CHAT_STREAM_FRAME_BYTES } from '@elevenex/shared';
import type { BackendLease } from '../backend-client/client';
import { forwardBackendRequest, type GatewayRequest } from '../backend-client/gateway-fetch';
import { object } from '../backend-client/terminal-validation';
import { readResponseJson, refusal, requestBackendJson } from '../backend-client/transport';
import { clearCookie, type PhoneAccess } from './access';
import { busy, failure, forbidden, invalid, PhoneError, stale, unavailable } from './errors';
import { nativeOperation } from './native';
import { address, decimal, documentRoute, portable, sameOrigin, type Address } from './routes';

const MiB = 1024 * 1024;
type Method = GatewayRequest['method'];
type Input = { readonly value?: Record<string, unknown>; readonly json?: string };
type Route = Address & { readonly scope: string };

function response(res: ServerResponse, status: number, value?: unknown): void {
  if (value === undefined) { res.writeHead(status).end(); return; }
  const bytes = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(bytes);
}

/** Browser fetch sends a JSON string of known length. Never accept an open upload. */
async function input(req: IncomingMessage, bytes: number): Promise<Input> {
  if (bytes === 0) return {};
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? ''))
    throw new PhoneError(415, 'content-type', 'Send JSON.');
  const chunks: Buffer[] = [];
  let read = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk) || (read += chunk.length) > bytes) invalid();
    chunks.push(chunk);
  }
  if (read !== bytes) invalid();
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return { json, value: object(JSON.parse(json)) };
  } catch { return invalid(); }
}

/** Forward SSE immediately, counting bytes between frame boundaries without
 * assembling a transcript or dropping acknowledgements when the reader stalls. */
async function stream(reply: Response, res: ServerResponse, route: Route, access: PhoneAccess,
  disconnected: AbortSignal, events: boolean): Promise<void> {
  if (!reply.body) throw unavailable();
  const reader = reply.body.getReader();
  res.setHeader('Content-Type', events ? 'text/event-stream' : 'application/json');
  res.statusCode = reply.status;
  if (events) {
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
  }
  const limit = route.path.endsWith('/chat/events') ? SESSION_CHAT_STREAM_FRAME_BYTES : 2 * MiB;
  let previousLine = false, frame = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      disconnected.throwIfAborted();
      access.check(route.scope);
      if (done) break;
      if (events) {
        for (const byte of value) {
          if (++frame > limit) throw unavailable();
          if (byte === 13) continue;
          if (byte === 10 && previousLine) frame = 0;
          previousLine = byte === 10;
        }
      }
      if (!res.write(value)) await once(res, 'drain', { signal: disconnected });
    }
    res.end();
  } finally { await reader.cancel().catch(() => undefined); }
}

async function forward(req: IncomingMessage, res: ServerResponse, access: PhoneAccess, route: Route, method: Method,
  { json }: Input, origin: string, lease: BackendLease, signal: AbortSignal): Promise<void> {
  const events = route.path.endsWith('/events');
  const cursor = req.headers['last-event-id'];
  if (events && req.headers.accept !== 'text/event-stream' ||
      cursor !== undefined && (!events || typeof cursor !== 'string' || !/^[\w:.-]{1,128}$/.test(cursor))) invalid();
  const session = await access.session(route.scope);
  signal.throwIfAborted();
  access.check(route.scope);
  const path = route.path + route.query;
  const request = new Request(origin + path, {
    method, signal, body: json, credentials: 'omit', cache: 'no-store', redirect: 'error',
    headers: {
      Accept: events ? 'text/event-stream' : 'application/json',
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...(cursor ? { 'Last-Event-ID': cursor } : {}),
    },
  });
  const reply = await forwardBackendRequest(request, {
    path, scope: route.scope, lease, method, session, responseLimit: 28 * MiB, uploadBytes: json ? Buffer.byteLength(json) : 0,
  }, origin, task => access.taskFinished(route.scope, task));
  try {
    access.check(route.scope);
    if (reply.status === 401) { access.closeDocument(route.scope); stale(); }
    if (reply.status >= 400) {
      const reason = await refusal(reply);
      throw new PhoneError(reply.status, reason.code ?? 'refused', reason.message ?? 'The machine refused the request.');
    }
    if (!reply.ok) throw unavailable();
    if (route.path === '/api/info') {
      const info = await readResponseJson(reply, 64 * 1024);
      if (!info || typeof info !== 'object' || !('backendSha' in info) || info.backendSha !== lease.endpoint.version) throw unavailable();
      access.check(route.scope);
      return response(res, 200, { backendSha: info.backendSha, machineId: access.machineId });
    }
    await stream(reply, res, route, access, signal, events);
  } finally { if (reply.body && !reply.body.locked) await reply.body.cancel().catch(() => undefined); }
}

function empty(body: Input): void {
  if (!body.value || Object.keys(body.value).length) invalid();
}

export class PhoneHttp {
  private uploads = 0;
  private replies = 0;
  constructor(private readonly origin: string, private readonly access: PhoneAccess,
    private readonly assets: (path: string, res: ServerResponse) => Promise<boolean>) {}

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const disconnected = new AbortController();
    const close = () => disconnected.abort();
    res.once('close', close);
    try {
      sameOrigin(req, this.origin);
      const target = address(req.url);
      const { path, query } = target;
      const method = req.method;
      const length = decimal(req.headers['content-length'] ?? '0', 0);
      if (length > 0 && method !== 'POST' && method !== 'PATCH') invalid();
      if (!path.startsWith('/phone/')) {
        if ((method === 'GET' || method === 'HEAD') && await this.assets(path, res)) return;
        throw new PhoneError(404, 'missing', 'Page unavailable.');
      }
      if (req.headers['x-elevenex-phone'] !== '1' || req.headers['sec-fetch-site'] === 'none' ||
          method !== 'GET' && method !== 'POST' && method !== 'PATCH' && method !== 'DELETE') forbidden();
      const pairing = path === '/phone/pair';
      if (!pairing) this.access.authenticate(req.headers.cookie);
      const lifecycle = pairing || path === '/phone/open' || path === '/phone/logout';
      const route = lifecycle ? undefined : documentRoute(target);
      const document = route && this.access.check(route.scope);
      if ((!route || route.path === '/close') && (method !== 'POST' || query)) forbidden();
      const limit = !route || route.path === '/close' ? 1024 :
        /^\/api\/code-workspaces\/\d+\/write$/.test(route.path) ? 12 * MiB : 2 * MiB;
      if (length > limit) throw new PhoneError(413, 'too-large', 'This request is too large.');
      if (this.uploads + length > 24 * MiB) busy();
      this.uploads += length;
      try {
        const cancelUpload = () => { if (!req.complete) req.destroy(); };
        document?.addEventListener('abort', cancelUpload, { once: true });
        let body: Input;
        try { body = await input(req, length); }
        finally { document?.removeEventListener('abort', cancelUpload); }
        disconnected.signal.throwIfAborted();
        if (pairing) {
          if (!body.value) invalid();
          res.setHeader('Set-Cookie', await this.access.pair(body.value, disconnected.signal));
          return response(res, 204);
        }
        this.access.authenticate(req.headers.cookie);
        if (!route || route.path === '/close') {
          empty(body);
          if (route) { this.access.check(route.scope); this.access.closeDocument(route.scope); }
          else if (path === '/phone/open') return response(res, 200, await this.access.open(disconnected.signal));
          else { void this.access.revoke(); res.setHeader('Set-Cookie', clearCookie); }
          return response(res, 204);
        }
        await this.domain(req, res, route, method, body, disconnected.signal);
      } finally { this.uploads -= length; }
    } catch (error) {
      if (res.destroyed || res.headersSent) { res.destroy(); return; }
      if (!req.complete) res.setHeader('Connection', 'close');
      const { status, code, message } = failure(error);
      response(res, status, { code, message });
    } finally { res.off('close', close); }
  }

  private async domain(req: IncomingMessage, res: ServerResponse, route: Route, method: Method,
    body: Input, disconnected: AbortSignal): Promise<void> {
    const { access, origin } = this;
    if (method !== 'GET' && route.query) invalid();
    const standard = portable(method, route);
    const events = standard && route.path.endsWith('/events');
    const document = access.check(route.scope);
    const lease = access.lease(route.scope, events);
    const deadline = new AbortController();
    let reserved = 0;
    const timeout = setTimeout(() => deadline.abort(), events ? 16 * 60_000 : 190_000);
    // The upstream lease can finish while the last bytes are still draining.
    // The document owns those writes too.
    const signal = AbortSignal.any([disconnected, deadline.signal, document]);
    const stop = () => {
      lease.release();
      if (res.headersSent && !res.writableFinished) res.destroy();
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      signal.throwIfAborted();
      if (standard) await forward(req, res, access, route, method, body, origin, lease, signal);
      else {
        let operation;
        try { operation = nativeOperation(route, method, body.value, route.scope, access.terminals.owner); }
        catch (error) {
          if (error instanceof PhoneError) throw error;
          return invalid();
        }
        // Native parsers need a complete JSON document. Reserve their maximum
        // through the last write so slow readers cannot retain 64 large files.
        const cost = operation.limit ?? 256 * 1024;
        if (this.replies + cost > 48 * MiB) busy();
        reserved = cost;
        this.replies += cost;
        if (operation.createsTerminal) access.terminals.track(lease.endpoint, access.machineId);
        const value = await requestBackendJson(lease.endpoint, operation, lease.signal);
        access.check(route.scope);
        signal.throwIfAborted();
        let projected;
        try { projected = operation.parse(value); } catch { throw unavailable(); }
        response(res, 200, projected);
      }
      if (!res.writableFinished) await once(res, 'finish', { signal });
    } catch (error) {
      access.check(route.scope);
      throw error;
    } finally {
      this.replies -= reserved;
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
      lease.release();
    }
  }
}
