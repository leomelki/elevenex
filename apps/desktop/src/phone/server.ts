import { createServer } from 'node:https';
import type { Socket } from 'node:net';
import { PhoneAccess, machineIdentity, type PhoneOwner } from './access';
import { phoneAssets, secureHeaders } from './assets';
import type { PhoneSettings } from './config';
import { unavailable } from './errors';
import { PhoneHttp } from './http';
import { PhoneSockets } from './sockets';

export interface PhoneHost {
  readonly code: string;
  /** Aborted when the code is consumed, cancelled or expires. */
  readonly waiting: AbortSignal;
  readonly ended: AbortSignal;
  readonly closed: Promise<void>;
  stop(): Promise<void>;
}

/** Called only after native opt-in. The desktop window owns the destination.
 * Losing that lease closes even idle TLS connections and pending handshakes. */
export async function startPhoneHost(settings: PhoneSettings, directory: string, owner: PhoneOwner,
  cancelled: AbortSignal): Promise<PhoneHost> {
  cancelled.throwIfAborted();
  const result = owner.client.lease(owner.windowId, owner.scopeId, 'http');
  if (!result.ok) throw unavailable();
  const anchor = result.value;
  const cancel = () => anchor.release();
  cancelled.addEventListener('abort', cancel, { once: true });
  let access: PhoneAccess | undefined;
  try {
    const [assets, identity] = await Promise.all([phoneAssets(directory, settings.origin), machineIdentity(anchor)]);
    if (owner.client.state(owner.windowId).scope?.id !== owner.scopeId || settings.expires <= Date.now()) throw unavailable();
    anchor.signal.throwIfAborted();
    access = new PhoneAccess(owner, anchor, identity, settings.expires);
    const host = await listen(settings, access, assets, anchor.signal, () => {
      cancelled.removeEventListener('abort', cancel);
      anchor.release();
    });
    return host;
  } catch (error) {
    cancelled.removeEventListener('abort', cancel);
    anchor.release();
    await access?.revoke();
    throw error;
  }
}

async function listen(settings: PhoneSettings, access: PhoneAccess, assets: Awaited<ReturnType<typeof phoneAssets>>,
  ended: AbortSignal, release: () => void): Promise<PhoneHost> {
  const { cert, key, origin, listen: host, port } = settings;
  const http = new PhoneHttp(origin, access, assets);
  const sockets = new PhoneSockets();
  const connections = new Set<Socket>();
  const serving = new WeakSet<Socket>();
  const server = createServer({
    cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 10_000, requestTimeout: 20_000, headersTimeout: 10_000,
    maxHeaderSize: 80 * 1024, keepAliveTimeout: 5000,
  }, (req, res) => {
    // HTTP/1 pipelining behind a stalled event stream would keep every
    // following response in memory. Accept another request only after finish.
    const socket = req.socket;
    if (serving.has(socket)) { socket.destroy(); return; }
    serving.add(socket);
    res.once('finish', () => serving.delete(socket));
    res.setTimeout(200_000, () => res.destroy());
    secureHeaders(res);
    void http.handle(req, res).catch(() => res.destroy());
  });
  server.maxConnections = 64;
  server.maxHeadersCount = 0; // Do not ignore a duplicate Host or Origin after a header count limit.
  server.maxRequestsPerSocket = 256;
  server.on('connection', socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('checkContinue', (_req, res) => res.writeHead(417, { Connection: 'close' }).end());
  server.on('upgrade', (req, socket, head) => {
    if (serving.has(req.socket)) { socket.destroy(); return; }
    socket.on('error', () => socket.destroy());
    sockets.upgrade(req, socket, head, origin, access);
  });

  let closing = false;
  let complete: () => void;
  const closed = new Promise<void>(resolve => { complete = resolve; });
  let grace: NodeJS.Timeout | undefined;
  const abort = () => { void stop(); };
  const certDeadline = setTimeout(abort, Math.min(settings.expires - Date.now(), 0x7fff_ffff));
  const stop = (): Promise<void> => {
    if (closing) return closed;
    closing = true;
    clearTimeout(certDeadline);
    clearTimeout(grace);
    ended.removeEventListener('abort', abort);
    access.ended.removeEventListener('abort', retire);
    const revoked = access.revoke();
    const disconnected = new Promise<void>(resolve => server.close(() => resolve()));
    sockets.close();
    for (const socket of connections) socket.destroy();
    release();
    void Promise.allSettled([revoked, disconnected]).then(() => complete());
    return closed;
  };
  // A denial or logout invalidates access synchronously. Leave enough time
  // for that final HTTP response to reach its caller before closing TCP.
  const retire = () => { grace = setTimeout(abort, 1000); };
  access.ended.addEventListener('abort', retire, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host, port, exclusive: true }, () => {
        server.off('error', reject);
        server.on('error', abort);
        resolve();
      });
    });
    ended.throwIfAborted();
    ended.addEventListener('abort', abort, { once: true });
    return { get code() { return access.invitationCode; }, waiting: access.waiting, ended: access.ended, closed, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
