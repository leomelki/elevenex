import type { OnBeforeRequestListenerDetails } from 'electron';
import type { TrustedSender } from '../ipc';
import { BACKEND_ORIGIN } from '../security';
import type { BackendClient } from './client';
import type { DesktopClientSessions } from './client-sessions';
import { forwardBackendRequest, type GatewayRequest } from './gateway-fetch';
import { BackendRequestError } from './transport';
import { legacyRoute } from './legacy-routes';

const maxUploadBytes = 2 * 1024 * 1024;
const maxReplyBytes = 28 * 1024 * 1024;
const requestPath = /^\/([a-f0-9-]{36})\/[a-f0-9-]{36}(\/api\/.+)$/;

interface Admission extends Pick<GatewayRequest, 'method' | 'path' | 'lease' | 'uploadBytes'> {
  readonly id: number;
  readonly window: number;
  readonly scope: string;
  started: boolean;
}

/**
 * Electron supplies the sender only to webRequest, and the request body and
 * response stream only to protocol.handle. Each desktop fetch has a unique URL
 * so a cancellation can target exactly one request, even for identical writes.
 */
export class BackendGateway {
  private readonly pending = new Map<string, Admission>();

  constructor(
    private readonly client: BackendClient,
    private readonly trusted: TrustedSender,
    private readonly shellOrigin: string,
    private readonly checkScope: (window: number, scope: string) => number | undefined,
    private readonly taskFinished: (window: number, scope: string, taskId: number) => void,
    private readonly sessions: Pick<DesktopClientSessions, 'resolve' | 'reject' | 'dispose'>,
  ) {}

  admit(details: OnBeforeRequestListenerDetails, url: URL): boolean {
    const { method, frame, webContents, webContentsId } = details;
    if (url.origin !== BACKEND_ORIGIN || url.username || url.password || url.hash ||
        details.resourceType !== 'xhr' || details.initiatorOrigin !== this.shellOrigin ||
        !webContents || webContents.isDestroyed() || webContentsId !== webContents.id ||
        !frame || !this.trusted(frame, webContents) || this.pending.has(url.href)) return false;
    if (method !== 'GET' && method !== 'POST' && method !== 'PATCH' && method !== 'DELETE') return false;
    const match = requestPath.exec(url.pathname);
    const scope = match?.[1], pathname = match?.[2];
    if (!scope || !pathname) return false;
    const path = pathname + url.search;
    // Only canonical relative API addresses can enter the client namespace.
    // The engine owns method, resource and role policy on supported versions.
    if (!/^\/api\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(pathname) ||
        path.length > 64 * 1024) return false;
    // The browser client sends JSON strings only. Never accept file, blob or
    // unbounded streaming uploads through this route.
    let bytes = 0;
    for (const part of details.uploadData ?? []) {
      if (!part.bytes || part.blobUUID || part.file) return false;
      bytes += part.bytes.byteLength;
      if (method === 'GET' || bytes > maxUploadBytes) return false;
    }
    const stream = method === 'GET' && pathname.endsWith('/chat/events');
    const result = this.client.lease(webContentsId, scope, stream ? 'stream' : 'http');
    if (!result.ok) return false;
    const lease = result.value;
    this.pending.set(url.href, {
      id: details.id, window: webContentsId, scope, path, method, lease, started: false, uploadBytes: bytes,
    });
    // Bound a lost protocol callback too. The longest operation (commit or
    // project cleanup) already has a shorter deadline in the browser client.
    const deadline = setTimeout(lease.release, stream ? 16 * 60_000 : 190_000);
    lease.signal.addEventListener('abort', () => {
      clearTimeout(deadline);
      this.pending.delete(url.href);
    }, { once: true });
    return true;
  }

  async handle(request: Request): Promise<Response> {
    const entry = this.pending.get(request.url);
    if (!entry || entry.started || request.method !== entry.method) return new Response(null, { status: 403 });
    entry.started = true;
    const { lease, window, scope } = entry;
    const origin = request.headers.get('origin');
    if ((origin && origin !== this.shellOrigin) || lease.signal.aborted) {
      lease.release();
      return new Response(null, { status: 403 });
    }
    try {
      const session = await this.sessions.resolve(window, scope);
      if (lease.signal.aborted) return Response.error();
      // Only a positively identified older engine may use native credentials.
      const legacy = session ? undefined : legacyRoute(entry.method, new URL(entry.path, BACKEND_ORIGIN));
      if (!session && (!legacy || entry.uploadBytes > legacy.bodyLimit)) {
        lease.release();
        return new Response(null, { status: 403 });
      }
      // Legacy engines cannot enforce the read-only, task-bound review role.
      if (legacy) {
        const boundTask = this.checkScope(window, scope);
        if (boundTask !== undefined && entry.path !== '/api/info' && legacy.reviewTaskId !== boundTask) {
          lease.release();
          return new Response(null, { status: 403 });
        }
      }
      const response = await forwardBackendRequest(request, {
        ...entry, session, responseLimit: legacy?.responseLimit ?? maxReplyBytes,
      }, this.shellOrigin, taskId => this.taskFinished(window, scope, taskId));
      if (session && response.status === 401) this.sessions.reject(window, scope, session);
      return response;
    } catch (error) {
      lease.release();
      // Protocol or credential rejection must not look like a network outage.
      if (error instanceof BackendRequestError)
        return new Response(null, { status: 403, headers: { 'Access-Control-Allow-Origin': this.shellOrigin } });
      return Response.error();
    }
  }

  cancel(id: number, url: string): void {
    const entry = this.pending.get(url);
    if (entry?.id === id) entry.lease.release();
  }

  dispose(): void {
    for (const entry of this.pending.values()) entry.lease.release();
    this.sessions.dispose();
  }
}
