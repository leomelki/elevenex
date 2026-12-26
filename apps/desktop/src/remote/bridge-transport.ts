import { needsDesktopViewerAccess } from './desktop-viewer-routes';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { browserSocks, browserLoopbackHost } from '@elevenex/browser-network';
import { Wire, SocketChannels, type WireMessage } from './wire';
import type { RemoteTransport } from './bootstrap';

/** Both desktop transports use the same private listener, service leases and browser policy. */
export function bridgeTransport(channel: Wire,
  hello: Extract<WireMessage, { type: 'hello' }>,
  exited: Promise<void>, stop: () => Promise<void>,
  remoteShell?: 'windows' | 'posix', relay = false,
): RemoteTransport {
  const channels = new SocketChannels(channel, relay);
  const servers = new Map<Server, Set<import('node:net').Socket>>();
  const browserProxies = new Set<Awaited<ReturnType<typeof browserSocks>>>();
  let closing = false;
  let sequence = 0;
  const health = (healthSignal: AbortSignal) => new Promise<{ ready: boolean; instance: string }>((resolve, reject) => {
    const id = ++sequence;
    const cleanup = () => { channel.removeListener('message', receive); channel.removeListener('closed', closed); healthSignal.removeEventListener('abort', aborted); };
    const receive = (message: WireMessage) => {
      if (message.type === 'pong' && message.id === id) { cleanup(); resolve({ ready: message.ready === true, instance: message.instance ?? '' }); }
    };
    const closed = () => { cleanup(); reject(new Error('Bridge closed')); };
    const aborted = () => { cleanup(); reject(healthSignal.reason); };
    channel.on('message', receive); channel.once('closed', closed); healthSignal.addEventListener('abort', aborted, { once: true });
    if (healthSignal.aborted) { aborted(); return; }
    try { channel.send({ type: 'ping', id }); } catch { closed(); }
  });
  const forward: RemoteTransport['forward'] = async (remotePort, localPort, onServiceChanged, targetHost) => {
    if (closing) throw new Error('Remote transport is closing');
    const sockets = new Set<import('node:net').Socket>();
    const authorization = remotePort === 0 ? `Bearer ${randomBytes(32).toString('hex')}` : null;
    const server = createServer({ highWaterMark: 16 * 1024, allowHalfOpen: true }, socket => {
      sockets.add(socket); socket.once('close', () => sockets.delete(socket));
      if (authorization === null) { channels.open(socket, remotePort, onServiceChanged, targetHost); return; }
      // The backend is a privileged API, unlike an explicitly forwarded dev
      // service. A website probing loopback must not acquire SSH authority.
      let header = Buffer.alloc(0);
      socket.setTimeout(5000, () => socket.destroy()); socket.on('error', () => socket.destroy());
      const authenticate = (chunk: Buffer) => {
        header = Buffer.concat([header, chunk]);
        const end = header.indexOf('\r\n\r\n');
        if (end < 0 && header.length <= 16384) return;
        socket.removeListener('data', authenticate); socket.pause();
        const lines = end < 0 ? [] : header.subarray(0, end).toString('latin1').split('\r\n');
        const auth = lines.filter(line => /^authorization:/i.test(line));
        if (end < 0 || end > 16384 || auth.length !== 1 || auth[0]?.slice(auth[0].indexOf(':') + 1).trim() !== authorization) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return;
        }
        socket.setTimeout(0);
        const requestLine = lines[0] ?? '';
        const upgrade = lines.some(line => /^upgrade:/i.test(line));
        const forwarded = lines.filter(line => !/^(?:authorization|x-elevenex-app-access):/i.test(line) && (upgrade || !/^connection:/i.test(line)));
        // Only authorized engine viewer routes receive the instance-scoped secret.
        // In particular, never forward it to a proxied development service.
        if (hello.appViewerAccess && needsDesktopViewerAccess(requestLine))
          forwarded.push('X-Elevenex-App-Access: ' + hello.appViewerAccess);
        if (!upgrade) forwarded.push('Connection: close');
        const request = Buffer.concat([Buffer.from(forwarded.join('\r\n') + '\r\n\r\n', 'latin1'), header.subarray(end + 4)]);
        // Both ends already support binary framing on authenticated private
        // channels. Chat can skip base64 and a second JSON layer on each SSE chunk.
        const binaryStream = relay || hello.appBinary === true && (upgrade
          ? /^GET \/api\/(?:task-apps\/[1-9]\d*\/[a-f0-9-]{36}|desktop-browser\/runtime\/tasks\/[1-9]\d*)\/stream HTTP\/1\.[01]$/.test(requestLine)
          : /^GET \/api\/desktop-workspace\/tasks\/[1-9]\d*\/sessions\/[1-9]\d*\/chat\/events(?:\?[^ ]*)? HTTP\/1\.[01]$/.test(requestLine));
        socket.unshift(request); channels.open(socket, remotePort, undefined, undefined, binaryStream);
      };
      socket.on('data', authenticate);
    });
    servers.set(server, sockets);
    try { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(localPort, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); }); }
    catch (error) { servers.delete(server); throw error; }
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Forward is unavailable');
    const close = async () => { servers.delete(server); for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); };
    if (closing) { await close(); throw new Error('Remote transport is closing'); }
    server.on('error', () => channel.close());
    // The first /api/info request already verifies the private backend.
    const probe = relay && remotePort === 0 ? true : new Promise<boolean>(resolve => {
      const id = ++sequence;
      const finish = (available: boolean) => { clearTimeout(timer); channel.removeListener('message', receive); channel.removeListener('closed', closed); resolve(available); };
      const receive = (frame: WireMessage) => { if (frame.type === 'probed' && frame.id === id) finish(frame.available); };
      const closed = () => finish(false);
      const timer = setTimeout(() => finish(false), 4000);
      channel.on('message', receive); channel.once('closed', closed);
      try { channel.send({ type: 'probe', id, port: remotePort, ...(targetHost === undefined ? {} : { host: targetHost }) }); } catch { finish(false); }
    });
    const reachable = await probe;
    if (closing) { await close(); throw new Error('Remote transport is closing'); }
    return { port: address.port, authorization, reachable, close };
  };
  const useDesktopSession = (requestSignal: AbortSignal) => new Promise<'switching' | 'signed-out'>((resolve, reject) => {
    const id = ++sequence;
    const cleanup = () => { channel.removeListener('message', receive); channel.removeListener('closed', closed); requestSignal.removeEventListener('abort', aborted); };
    const receive = (message: WireMessage) => {
      if (message.type === 'desktop-session-result' && message.id === id) { cleanup(); resolve(message.outcome); }
    };
    const closed = () => { cleanup(); reject(new Error('The connection closed before the engine replied. Reconnect and check whether apps are available.')); };
    const aborted = () => { cleanup(); reject(requestSignal.reason); };
    channel.on('message', receive); channel.once('closed', closed); requestSignal.addEventListener('abort', aborted, { once: true });
    if (requestSignal.aborted) { aborted(); return; }
    try { channel.send({ type: 'desktop-session', id }); } catch { closed(); }
  });
  return { instance: hello.instance, remoteShell, exited, health, forward, receivedAt: () => channel.receivedAt,
    ...(hello.session ? { windowsSession: hello.session } : {}),
    ...(hello.session === 'background' ? { useDesktopSession } : {}),
    browserProxy: async (authorize: (host: string, port: number) => void) => {
      if (closing || !hello.browserProxy) throw new Error('Reconnect this server to enable local browser tabs.');
      const proxy = await browserSocks(async (host, port) => {
        if (closing) throw new Error('Remote transport closed');
        authorize(host, port);
        return { host, port };
      }, (socket, target, opened) => {
        if (closing) { socket.destroy(); return; }
        if (browserLoopbackHost(target.host)) {
          const host = target.host === '::' || target.host === '::1' ? '::1' : '127.0.0.1';
          channels.open(socket, target.port, opened, host);
        } else channels.openBrowser(socket, target.host, target.port, opened);
      });
      if (closing) { await proxy.close(); throw new Error('Remote transport closed'); }
      browserProxies.add(proxy);
      return { port: proxy.port, disconnect: () => proxy.disconnect(), close: async () => { browserProxies.delete(proxy); await proxy.close(); } };
    },
    close: async () => {
      closing = true; channels.dispose(); channel.close();
      for (const sockets of servers.values()) for (const socket of sockets) socket.destroy();
      await stop();
      await Promise.all([...browserProxies].map(proxy => proxy.close())); browserProxies.clear();
      await Promise.all([...servers.keys()].map(server => new Promise<void>(resolve => server.close(() => resolve())))); servers.clear();
    },
  };
}
