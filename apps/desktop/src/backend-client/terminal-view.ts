import type { TaskTerminalShown } from '@elevenex/shared';
import type { MessagePortMain } from 'electron';
import { WebSocket } from 'ws';
import type { BackendLease } from './client';
import { terminalsPath } from './terminal-validation';
import { backendOperationUrl } from './transport';

/** A snapshot of 4 MiB with its header. */
const LONGEST_FRAME = 5 * 1024 * 1024;
/** One part of a paste, which JSON can make six times longer. */
const LONGEST_MESSAGE = 512 * 1024;
/** The engine asks for a sign of life every 15 seconds. */
const SILENCE = 35_000;

/**
 * Connects a window with the engine's view of one terminal and passes what they
 * say to each other through. The engine counts what was drawn and holds back,
 * numbers the input and refuses what does not follow the protocol, so there is
 * nothing to keep or to understand here.
 */
export function connectTerminalView(
  port: Pick<MessagePortMain, 'postMessage' | 'close' | 'on' | 'start'>, lease: BackendLease, shown: TaskTerminalShown,
  diagnose?: (reason: string) => void,
): void {
  const { endpoint, signal } = lease;
  const path = `${terminalsPath(shown.taskId, shown.terminalId)}/view?after=${shown.after}${shown.generation ? '&generation=' + shown.generation : ''}`;
  const url = backendOperationUrl(endpoint, path);
  url.protocol = 'ws:';
  const socket = new WebSocket(url, {
    headers: endpoint.headers, perMessageDeflate: false, maxPayload: LONGEST_FRAME, handshakeTimeout: 20_000, followRedirects: false,
  });
  let ended = false, heard = Date.now();
  /** What the window wants before the engine has answered: its size and the focus. */
  const early: string[] = [];
  // A broken tunnel must not leave a terminal that looks alive.
  const alive = setInterval(() => { if (Date.now() - heard > SILENCE) socket.terminate(); }, SILENCE / 2);
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(alive);
    signal.removeEventListener('abort', end);
    // Unlike `terminate`, this sends what was typed last.
    socket.close();
    port.postMessage(null);
    port.close();
    lease.release();
  };
  signal.addEventListener('abort', end, { once: true });
  socket.on('open', () => { for (const message of early.splice(0)) socket.send(message); });
  socket.on('ping', () => { heard = Date.now(); });
  socket.on('message', (data: Buffer, binary) => {
    heard = Date.now();
    if (ended) return;
    if (!binary) return end();
    // The buffer may be part of a larger one, which would be sent as a whole.
    port.postMessage(Uint8Array.from(data));
  });
  socket.on('error', error => { if (!ended) diagnose?.(error.message); });
  socket.on('close', (code, reason) => { if (!ended) diagnose?.(`closed with ${code} ${reason.toString()}`.trim()); end(); });
  port.on('close', end);
  port.on('message', ({ data }) => {
    if (typeof data !== 'string' || data.length > LONGEST_MESSAGE) return end();
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
    else if (early.push(data) > 64) end();
  });
  port.start();
}
