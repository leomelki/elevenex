import type { MessagePortMain } from 'electron';
import { TASK_APP_PICTURE_BYTES } from '@elevenex/shared';
import { WebSocket } from 'ws';
import type { BackendLease } from '../backend-client/client';
import { backendOperationUrl } from '../backend-client/transport';

/** A part of a pasted text, with its JSON. */
const LONGEST_MESSAGE = 8 * 1024;
/** The engine asks for a sign of life every 10 seconds. */
const SILENCE = 25_000;

/**
 * Connects a window with the engine's view of one app and passes what they say
 * to each other through. The engine sends no more than was painted, checks the
 * input and lets go of keys when a window leaves, so there is nothing to keep
 * or to understand here.
 */
export function connectAppView(
  port: Pick<MessagePortMain, 'postMessage' | 'close' | 'on' | 'start'>, lease: BackendLease, path: string,
): void {
  const { endpoint, signal } = lease;
  const url = backendOperationUrl(endpoint, path + '/view');
  url.protocol = 'ws:';
  const socket = new WebSocket(url, {
    headers: endpoint.headers, perMessageDeflate: false, maxPayload: TASK_APP_PICTURE_BYTES, handshakeTimeout: 20_000, followRedirects: false,
  });
  let ended = false, heard = Date.now();
  // A broken tunnel must not leave a picture that looks alive.
  const alive = setInterval(() => { if (Date.now() - heard > SILENCE) socket.terminate(); }, SILENCE / 2);
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(alive);
    signal.removeEventListener('abort', end);
    socket.close();
    port.postMessage(null);
    port.close();
    lease.release();
  };
  signal.addEventListener('abort', end, { once: true });
  socket.on('ping', () => { heard = Date.now(); });
  socket.on('message', (data: Buffer, binary) => {
    heard = Date.now();
    // The buffer may be part of a larger one, which would be sent as a whole.
    if (!ended) port.postMessage(binary ? Uint8Array.from(data) : data.toString('utf8'));
  });
  // `close` follows.
  socket.on('error', () => undefined);
  socket.on('close', end);
  port.on('close', end);
  port.on('message', ({ data }) => {
    if (typeof data !== 'string' || data.length > LONGEST_MESSAGE) return end();
    // Nothing can be done in an app before its first picture.
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
  });
  port.start();
  if (signal.aborted) end();
}
