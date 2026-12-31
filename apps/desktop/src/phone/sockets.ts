import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { BackendLease } from '../backend-client/client';
import { object } from '../backend-client/terminal-validation';
import { backendOperationUrl } from '../backend-client/transport';
import type { PhoneAccess } from './access';
import { failure, forbidden } from './errors';
import { address, documentRoute, sameOrigin } from './routes';
import { viewer, type Viewer } from './viewer';

const maxInput = 512 * 1024;
const socketBounds = { perMessageDeflate: false, maxFragments: 1024, maxBufferedChunks: 2048, closeTimeout: 2000 };

function closePeer(peer: WebSocket, code: number): void {
  if (peer.readyState === WebSocket.CONNECTING) { peer.terminate(); return; }
  if (peer.readyState !== WebSocket.OPEN) return;
  if (code === 1005) peer.close();
  else if (code === 4001) peer.close(code, 'taken');
  else if (code >= 3000 && code <= 4999 || code >= 1000 && code <= 1014 && ![1004, 1006].includes(code)) peer.close(code);
  else peer.close(1011);
}

function connect(phone: WebSocket, channel: Viewer, lease: BackendLease, current: () => void): void {
  const { signal, endpoint } = lease;
  const url = backendOperationUrl(endpoint, channel.path);
  url.protocol = 'ws:';
  // Do not admit input until this particular engine accepts its viewer. No
  // reconnect queue. Closing either end flushes a final frame or "taken" event.
  phone.pause();
  const engine = new WebSocket(url, {
    ...socketBounds, headers: endpoint.headers, followRedirects: false, handshakeTimeout: 15_000, maxPayload: channel.outputLimit,
  });
  let ended = false, heardPhone = Date.now(), heardEngine = heardPhone;
  const heartbeat = setInterval(() => {
    const now = Date.now();
    if (now - heardPhone > 40_000 || now - heardEngine > 40_000) { end(1011); return; }
    if (phone.readyState === WebSocket.OPEN) phone.ping();
  }, 15_000);
  const deadline = setTimeout(() => end(1001), 60 * 60_000);
  const revoke = () => end(1008);
  function end(code: number): void {
    if (ended) return;
    ended = true;
    clearTimeout(deadline);
    clearInterval(heartbeat);
    signal.removeEventListener('abort', revoke);
    closePeer(phone, code);
    closePeer(engine, code);
    lease.release();
  }
  engine.once('open', () => { if (!ended) phone.resume(); });
  engine.on('ping', () => { heardEngine = Date.now(); });
  phone.on('pong', () => { heardPhone = Date.now(); });
  for (const peer of [phone, engine]) {
    peer.on('error', () => end(1011));
    peer.once('close', code => end(code));
  }

  // Pause the source while the destination is blocked. A single TCP read can
  // still contain several complete messages, so bound that overshoot as well.
  function pipe(source: WebSocket, destination: WebSocket, limit: number): void {
    let pending = 0;
    source.on('message', (bytes: Buffer, binary) => {
      if (ended) return;
      try {
        current();
        if (destination.readyState !== WebSocket.OPEN || !Buffer.isBuffer(bytes) || bytes.length > limit) return end(1009);
        let message: string | Buffer | undefined;
        if (source === phone) {
          heardPhone = Date.now();
          if (binary) return end(1003);
          message = channel.request(object(JSON.parse(bytes.toString('utf8'))));
        } else {
          heardEngine = Date.now();
          message = channel.response(bytes, binary);
        }
        if (message === undefined) return;
        if (Buffer.byteLength(message) > limit) return end(1009);
        if (pending >= 256 || destination.bufferedAmount > limit + 512 * 1024) return end(1013);
        pending++;
        destination.send(message, { binary: typeof message !== 'string', compress: false }, error => {
          pending--;
          if (error) end(1011);
          else if (!ended && source.isPaused && pending === 0) source.resume();
        });
        if (pending >= 32 || destination.bufferedAmount > 128 * 1024) source.pause();
      } catch { end(source === phone ? 1008 : 1011); }
    });
  }
  pipe(phone, engine, channel.inputLimit);
  pipe(engine, phone, channel.outputLimit);
  signal.addEventListener('abort', revoke, { once: true });
  if (signal.aborted) revoke();
}

export class PhoneSockets {
  private readonly server = new WebSocketServer({ ...socketBounds, noServer: true, clientTracking: false, maxPayload: maxInput });

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, origin: string, access: PhoneAccess): void {
    let lease: BackendLease | undefined;
    try {
      sameOrigin(req, origin, true);
      if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
          req.headers['sec-websocket-version'] !== '13' || req.headers['sec-websocket-protocol'] !== undefined ||
          req.headers['content-length'] !== undefined) forbidden();
      access.authenticate(req.headers.cookie);
      const route = documentRoute(address(req.url));
      access.check(route.scope);
      const channel = viewer(route, route.scope);
      const held = access.lease(route.scope, true);
      lease = held;
      // The ws server verifies the handshake before any engine request.
      socket.once('close', held.release);
      this.server.handleUpgrade(req, socket, head, peer => {
        // After the handshake, ws owns close ordering. Releasing from the
        // underlying TCP socket first would replace a normal close with 1008.
        socket.off('close', held.release);
        try { connect(peer, channel, held, () => access.check(route.scope)); }
        catch { peer.terminate(); held.release(); }
      });
    } catch (error) {
      lease?.release();
      const { status, code, message } = failure(error);
      const body = JSON.stringify({ code, message });
      socket.end('HTTP/1.1 ' + status + ' Rejected\r\nConnection: close\r\nContent-Type: application/json\r\n' +
        'Cache-Control: no-store\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
    }
  }

  close(): void { this.server.close(); }
}
