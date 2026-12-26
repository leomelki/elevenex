import type { OnBeforeRequestListenerDetails } from 'electron';
import type { TrustedSender } from '../ipc';
import { BACKEND_ORIGIN } from '../security';
import type { BackendClient } from './client';
import { forwardBackendRequest, type GatewayRequest } from './gateway-fetch';
import { backendRoute } from './routes';

const requestPath = /^\/([a-f0-9-]{36})\/[a-f0-9-]{36}(\/api\/.+)$/;

interface Admission extends GatewayRequest {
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
    private readonly checkScope: (window: number, scope: string, reviewTaskId?: number) => void,
    private readonly taskFinished: (window: number, scope: string, taskId: number) => void,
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
    const route = backendRoute(method, new URL(path, BACKEND_ORIGIN));
    if (!route) return false;
    // The browser client sends JSON strings only. Never accept file, blob or
    // unbounded streaming uploads through this route.
    let bytes = 0;
    for (const part of details.uploadData ?? []) {
      if (!part.bytes || part.blobUUID || part.file) return false;
      bytes += part.bytes.byteLength;
      if (bytes > route.bodyLimit) return false;
    }
    try {
      this.checkScope(webContentsId, scope, route.reviewTaskId);
    } catch {
      return false;
    }
    const result = this.client.lease(webContentsId, scope, 'http');
    if (!result.ok) return false;
    const lease = result.value;
    this.pending.set(url.href, {
      id: details.id, window: webContentsId, scope, path, method, route, lease, started: false, uploadBytes: bytes,
    });
    // Bound a lost protocol callback too. The longest operation (commit or
    // project cleanup) already has a shorter deadline in the browser client.
    const deadline = setTimeout(lease.release, 190_000);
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
    if ((origin && origin !== this.shellOrigin) || this.client.state(window).scope?.id !== scope) {
      lease.release();
      return new Response(null, { status: 403 });
    }
    return forwardBackendRequest(request, entry, this.shellOrigin,
      taskId => this.taskFinished(window, scope, taskId));
  }

  cancel(id: number, url: string): void {
    const entry = this.pending.get(url);
    if (entry?.id === id) entry.lease.release();
  }

  dispose(): void {
    for (const entry of this.pending.values()) entry.lease.release();
  }
}
