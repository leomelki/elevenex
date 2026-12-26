import { once } from 'node:events';
import type { Duplex } from 'node:stream';
import { connect, createSecureContext, TLSSocket } from 'node:tls';
import { WebSocket, createWebSocketStream } from 'ws';
import { boundedBody } from '../backend/download';
import { fingerprint, type Identity } from './identity';

const origin = 'https://connect.elevenex.app';
export class Revoked extends Error {}

export async function request(path: string, signal: AbortSignal, token?: string, data?: object): Promise<unknown> {
  const response = await fetch(origin + '/v1/' + path, {
    method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: { 'Content-Type': 'application/json', ...(path === 'devices' ? { 'X-Elevenex-Hosts': '1' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 && token) throw new Revoked();
    throw new Error('Connect request failed');
  }
  return JSON.parse((await boundedBody(response, 2300000)).toString('utf8'));
}

export function relay(path: string, token: string, signal: AbortSignal): WebSocket {
  signal.throwIfAborted();
  const socket = new WebSocket('wss://connect.elevenex.app/v1/' + path, {
    handshakeTimeout: 15000, followRedirects: false, perMessageDeflate: false,
    maxPayload: path === 'watch' ? 4096 : 1024 * 1024, headers: { Authorization: 'Bearer ' + token, ...(path === 'watch' ? { 'X-Elevenex-Hosts': '1' } : {}) },
  });
  const stop = () => socket.terminate();
  socket.on('error', stop);
  signal.addEventListener('abort', stop, { once: true });
  socket.once('close', () => signal.removeEventListener('abort', stop));
  return socket;
}

/** The relay may route or replace arbitrary bytes. Neither side exposes a
 * single application byte until TLS proves possession of the exact pinned key. */
export async function authenticate(socket: Duplex, server: boolean, local: Identity, expected: string, signal: AbortSignal): Promise<TLSSocket> {
  const context = createSecureContext({ cert: local.cert, key: local.key, minVersion: 'TLSv1.3' });
  const options = { secureContext: context, rejectUnauthorized: false };
  const tls = server ? new TLSSocket(socket, { ...options, isServer: true, requestCert: true })
    : connect({ ...options, socket });
  const stop = () => { tls.destroy(); socket.destroy(); };
  tls.on('error', stop);
  socket.on('error', stop);
  const closed = new AbortController();
  tls.once('close', () => { closed.abort(); socket.destroy(); signal.removeEventListener('abort', stop); });
  socket.once('close', () => tls.destroy());
  signal.addEventListener('abort', stop, { once: true });
  try {
    await once(tls, server ? 'secure' : 'secureConnect', {
      signal: AbortSignal.any([signal, closed.signal, AbortSignal.timeout(20000)]),
    });
    const peer = tls.getPeerX509Certificate();
    if (!peer || fingerprint(peer.raw) !== expected || expected === local.id || tls.isSessionReused()) throw new Error('Unrecognized device');
    return tls;
  } catch (error) { stop(); throw error; }
}

export async function tunnel(identity: Identity, token: string, peer: string, signal: AbortSignal, ticket?: string): Promise<Duplex> {
  const connection = relay(ticket ? 'accept/' + ticket : 'dial/' + peer, token, signal);
  const stream = createWebSocketStream(connection);
  // A TLS failure must also terminate half-open WebSockets during upgrade.
  stream.on('error', () => connection.terminate());
  connection.once('close', () => stream.destroy());
  return authenticate(stream, !!ticket, identity, peer, signal);
}
