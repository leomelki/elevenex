import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { BackendManager } from '../backend/manager';
import { bridgeTransport, type RemoteTransport } from '../remote/bridge-transport';
import { BrowserDestinations } from '../remote/browser-destination';
import { Wire, SocketChannels, type WireMessage } from '../remote/wire';
import { desktopRequest } from './transport-request';

/** Callers must finish authenticating both endpoints before transferring ownership. */
function desktopWire(stream: Duplex): Wire {
  const wire = new Wire(stream, stream);
  const close = () => wire.close();
  // A local revocation can destroy the stream without delivering EOF.
  stream.once('close', close);
  wire.once('closed', () => stream.destroy());
  return wire;
}

/** One connection owns its forwards, without taking ownership of the shared engine. */
export function serveDesktop(stream: Duplex, backend: BackendManager): void {
  if (stream.destroyed) return;
  const wire = desktopWire(stream);
  const premature = () => wire.close();
  wire.once('message', premature);
  stream.resume();
  void backend.start().then(status => {
    if (stream.destroyed) return;
    const access = backend.codeAccess();
    if (status.phase !== 'ready' || !access || !/^[a-f0-9]{64}$/.test(access)) return wire.close();
    const endpoint = new URL(status.url);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port) return wire.close();
    const port = Number(endpoint.port);
    const current = () => {
      const state = backend.snapshot();
      return state.phase === 'ready' && state.url === status.url && backend.codeAccess() === access;
    };
    if (!current()) return wire.close();
    wire.off('message', premature);
    const unsubscribe = backend.subscribe(() => { if (!current()) wire.close(); });
    const channels = new SocketChannels(wire, 'connect');
    const destinations = new BrowserDestinations();
    const probes = new Set<Socket>();
    const instance = randomUUID();
    let lastChannel = 0;
    wire.once('closed', () => {
      unsubscribe();
      destinations.close();
      for (const socket of probes) socket.destroy();
      probes.clear();
    });
    wire.on('message', (message: WireMessage) => {
      // SocketChannels handles data and credits directly. Lifecycle changes
      // retire the whole wire synchronously via the backend subscription.
      if (message.type !== 'ping' && message.type !== 'probe' &&
          message.type !== 'open' && message.type !== 'browser-open') return;
      if (!current()) return wire.close();
      if (message.type === 'open' || message.type === 'browser-open') {
        // Never allow late events from a closed socket to target a reused ID.
        if (message.id <= lastChannel || message.id > 0xffffffff) return wire.close();
        lastChannel = message.id;
      }
      if (message.type === 'ping') {
        wire.send({ type: 'pong', id: message.id, ready: true, instance });
      } else if (message.type === 'open') {
        // A public service forward must never bypass the protected API forward.
        if (message.port === port) return wire.send({ type: 'error', id: message.id });
        channels.accept(message.id, message.port, message.port ? '' : { port, authorize: desktopRequest(access) }, message.host);
      } else if (message.type === 'browser-open') {
        channels.acceptBrowser(message.id, message.host, message.port, (host, target) => destinations.resolve(host, target));
      } else if (message.type === 'probe') {
        if (!message.port || message.port === port || probes.size >= 32)
          return wire.send({ type: 'probed', id: message.id, available: false });
        const socket = new Socket();
        probes.add(socket);
        const finish = (available: boolean) => {
          if (!probes.delete(socket)) return;
          socket.destroy();
          try { wire.send({ type: 'probed', id: message.id, available }); }
          catch { wire.close(); }
        };
        socket.setTimeout(3000, () => finish(false));
        socket.once('error', () => finish(false));
        socket.connect(message.port, message.host ?? '127.0.0.1', () => finish(true));
      }
    });
    wire.send({ type: 'hello', version: status.version, instance, ready: true, agentForwarding: false, browserProxy: true, appBinary: true });
  }).catch(() => wire.close());
}

/** No buffering across reconnects. A lost request has an unknown outcome. */
export function openDesktop(stream: Duplex, signal: AbortSignal): Promise<RemoteTransport> {
  if (stream.destroyed) return Promise.reject(new Error('Connect stream is closed'));
  const wire = desktopWire(stream);
  const abort = () => wire.close();
  signal.addEventListener('abort', abort, { once: true });
  const exited = new Promise<void>(resolve => wire.once('closed', () => {
    signal.removeEventListener('abort', abort);
    resolve();
  }));
  return new Promise<RemoteTransport>((resolve, reject) => {
    const closed = () => reject(signal.reason ?? new Error('Connect stream closed during startup'));
    wire.once('closed', closed);
    if (signal.aborted) return wire.close();
    wire.once('message', (hello: WireMessage) => {
      if (hello.type !== 'hello' || !hello.ready || !hello.instance) return wire.close();
      const transport = bridgeTransport(wire, hello, {
        // Headless hosts run the same bridge as OpenSSH, with a private
        // socket, viewer capability and per-channel binary negotiation.
        mode: hello.appViewerAccess ? 'ssh' : 'connect', exited, stop: async () => { wire.close(); },
      });
      wire.off('closed', closed);
      wire.once('closed', () => { void transport.close(); });
      resolve(transport);
    });
    stream.resume();
  });
}
