import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { browserSocks, browserLoopbackHost } from '@elevenex/browser-network';
import type { Link } from './link';

/** Something on this computer that leads to the other machine. */
export interface Listening { readonly port: number; close(): Promise<void> }

export interface RemoteTransport {
  /** The commit the engine there was built from. */
  readonly version: string;
  readonly remoteShell?: 'posix' | 'windows';
  readonly connectEnrollment?: true;
  /** Windows only: the engine was started while nobody was signed in, so apps have no screen. */
  readonly background: boolean;
  readonly exited: Promise<void>;
  /** The engine, for whoever sends these headers with the first request of a connection. */
  engine(): Promise<Listening & { readonly headers: Readonly<Record<string, string>> }>;
  /** A server on that machine. `reachable` says whether something answers there now. */
  forward(port: number, localPort: number, changed?: (available: boolean) => void, host?: string): Promise<Listening & { readonly reachable: boolean }>;
  /** A SOCKS proxy that sees the web from there. */
  browserProxy(authorize: (host: string, port: number) => void): Promise<Listening & { disconnect(): void }>;
  /** Resolves when the other side answers. */
  ping(signal: AbortSignal): Promise<void>;
  receivedAt(): number;
  /** Start the engine again where it has a screen. */
  toScreen(signal: AbortSignal): Promise<'switching' | 'signed-out'>;
  close(): Promise<void>;
}

/** What a transport is made of, however the connection came about. */
export interface Connected {
  readonly link: Link;
  readonly version: string;
  readonly background: boolean;
  readonly remoteShell?: 'posix' | 'windows';
  readonly connectEnrollment?: true;
  /** The person's wish cannot be fulfilled. */
  readonly signedOut?: (heard: () => void) => () => void;
  stop(): Promise<void>;
}

const HEAD = 128 * 1024;

export function remoteTransport({ link, stop, signedOut, ...about }: Connected): RemoteTransport {
  const open = new Map<Server, Set<Socket>>();
  const proxies = new Set<Awaited<ReturnType<typeof browserSocks>>>();
  let closing: Promise<void> | undefined;

  const reach = (socket: Socket, target: string, changed?: (available: boolean) => void): Duplex | undefined => {
    let channel: Duplex;
    try { channel = link.open(target); }
    catch { socket.destroy(); changed?.(false); return undefined; }
    let answered = false;
    channel.once('connect', () => { answered = true; changed?.(true); });
    channel.once('close', () => { if (!answered) changed?.(false); });
    join(socket, channel);
    return channel;
  };

  const listen = async (port: number, accept: (socket: Socket) => void): Promise<Listening> => {
    if (closing) throw new Error('The connection is being closed.');
    const sockets = new Set<Socket>();
    const server = createServer({ allowHalfOpen: true, noDelay: true }, socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket)).on('error', () => socket.destroy());
      accept(socket);
    });
    open.set(server, sockets);
    const close = async () => {
      open.delete(server);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    };
    try { await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve)); }
    catch (error) { open.delete(server); throw error; }
    const address = server.address();
    if (closing || !address || typeof address === 'string') { await close(); throw new Error('The connection is being closed.'); }
    return { port: address.port, close };
  };

  const answers = (target: string) => new Promise<boolean>(resolve => {
    let channel: Duplex;
    try { channel = link.open(target); } catch { resolve(false); return; }
    const timer = setTimeout(() => channel.destroy(), 4000);
    channel.on('error', () => undefined).once('close', () => { clearTimeout(timer); resolve(false); });
    channel.once('connect', () => { resolve(true); channel.destroy(); });
  });

  return {
    ...about,
    exited: link.closed,
    receivedAt: () => link.receivedAt,
    ping: signal => link.ping(signal),
    async engine() {
      // Every program on this computer can connect to a port. The first request
      // of a connection has to prove that it comes from this app.
      const secret = `Bearer ${randomBytes(32).toString('hex')}`;
      const listening = await listen(0, socket => {
        const timer = setTimeout(() => socket.destroy(), 5000);
        socket.once('close', () => clearTimeout(timer));
        let heard = Buffer.alloc(0);
        socket.on('data', function admit(bytes: Buffer) {
          heard = Buffer.concat([heard, bytes]);
          const end = heard.indexOf('\r\n\r\n');
          if (end < 0 && heard.length <= HEAD) return;
          socket.off('data', admit).pause();
          clearTimeout(timer);
          const proofs = end < 0 ? [] : heard.subarray(0, end).toString('latin1').split('\r\n').slice(1).filter(line => /^authorization:/i.test(line));
          if (proofs.length !== 1 || proofs[0]!.slice(proofs[0]!.indexOf(':') + 1).trim() !== secret) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
          socket.unshift(heard);
          reach(socket, 'engine');
        });
      });
      return { ...listening, headers: { Authorization: secret } };
    },
    async forward(port, localPort, changed, host = '127.0.0.1') {
      const target = `local ${host.includes(':') ? `[${host}]` : host}:${port}`;
      const listening = await listen(localPort, socket => { reach(socket, target, changed); });
      return { ...listening, reachable: await answers(target) };
    },
    async browserProxy(authorize) {
      if (closing) throw new Error('The connection is being closed.');
      const proxy = await browserSocks((host, port) => { authorize(host, port); return Promise.resolve({ host, port }); }, (socket, { host, port }, opened) => {
        const isHere = browserLoopbackHost(host), address = isHere ? (host === '::' || host === '::1' ? '::1' : '127.0.0.1') : host;
        reach(socket, `${isHere ? 'local' : 'web'} ${address.includes(':') ? `[${address}]` : address}:${port}`, opened);
      });
      if (closing) { await proxy.close(); throw new Error('The connection is being closed.'); }
      proxies.add(proxy);
      return { port: proxy.port, disconnect: () => proxy.disconnect(), close: async () => { proxies.delete(proxy); await proxy.close(); } };
    },
    toScreen: signal => new Promise((resolve, reject) => {
      const stopped = signedOut?.(() => { done(); resolve('signed-out'); });
      const aborted = () => { done(); reject(signal.reason); };
      const done = () => { stopped?.(); signal.removeEventListener('abort', aborted); };
      signal.addEventListener('abort', aborted, { once: true });
      // The engine ends, and the connection with it. The next one starts another.
      void link.closed.then(() => { done(); resolve('switching'); });
      link.order('toScreen');
    }),
    close: () => closing ??= Promise.resolve().then(async () => {
      link.close();
      for (const sockets of open.values()) for (const socket of sockets) socket.destroy();
      await Promise.all([stop(), ...[...proxies].map(proxy => proxy.close()),
        ...[...open.keys()].map(server => new Promise<void>(resolve => server.close(() => resolve())))]);
    }),
  };
}

/** Two streams that end together, each direction on its own. */
export function join(one: Duplex, other: Duplex): void {
  one.pipe(other);
  other.pipe(one);
  for (const [stream, peer] of [[one, other], [other, one]] as const) {
    stream.on('error', () => peer.destroy());
    // What was already given to the peer may still be on its way out.
    stream.once('close', () => { if (!peer.writableEnded || !stream.readableEnded) peer.destroy(); });
  }
}
