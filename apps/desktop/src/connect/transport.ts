import { spawn } from 'node:child_process';
import type { Duplex } from 'node:stream';
import type { BackendManager } from '../backend/manager';
import type { ConnectOptions } from '../remote/bootstrap';
import { followBridge } from '../remote/bridge';
import { failure, RemoteError } from '../remote/failure';
import { Link } from '../remote/link';
import { remoteTransport, type RemoteTransport } from '../remote/transport';

/**
 * Let a device in. The engine's own program carries its connections, as it does
 * over SSH, and gets the key from here: neither the device nor the relay sees it.
 * Callers must finish authenticating both endpoints before transferring ownership.
 */
export function serveDesktop(stream: Duplex, backend: Pick<BackendManager, 'start' | 'key' | 'subscribe'>, program: () => readonly [string, ...string[]]): void {
  if (stream.destroyed) return;
  stream.on('error', () => undefined);
  void backend.start().then(status => {
    const key = backend.key();
    if (stream.destroyed || status.phase !== 'ready' || !key) { stream.destroy(); return; }
    const [command, ...args] = program();
    const bridge = spawn(command, [...args, 'bridge', '--shared'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    // It leaves by itself when either end is gone.
    const close = () => { stream.destroy(); bridge.stdin.destroy(); };
    bridge.once('error', close).once('exit', close);
    bridge.stdin.on('error', close);
    // Revocation ends the stream at once, and a new engine has another key.
    stream.once('close', close);
    const unsubscribe = backend.subscribe(() => { if (backend.key() !== key) close(); });
    bridge.once('close', unsubscribe);
    bridge.stdin.write(JSON.stringify({ port: Number(new URL(status.url).port), key }) + '\n');
    stream.pipe(bridge.stdin);
    bridge.stdout.pipe(stream);
  }).catch(() => stream.destroy());
}

/** Nothing is kept across connections. The outcome of a lost request is unknown. */
export async function openDesktop(stream: Duplex, signal: AbortSignal, waiting?: ConnectOptions['waiting']): Promise<RemoteTransport> {
  const { link, ready } = followBridge(news => new Link(stream, stream, news), { waiting });
  const stop = () => { link.close(); stream.destroy(); };
  signal.addEventListener('abort', stop, { once: true });
  void link.closed.then(() => { signal.removeEventListener('abort', stop); stream.destroy(); });
  if (signal.aborted || stream.destroyed) stop();
  try {
    const { version, background, signedOut } = await ready;
    return remoteTransport({ link, version, background, signedOut, stop: async () => { stream.destroy(); } });
  } catch (error) {
    stop();
    signal.throwIfAborted();
    if (error instanceof RemoteError) throw error;
    if (link.receivedLegacyGreeting) throw failure('runtime', 'compatibility',
      'The other computer is running an older, incompatible version of Elevenex. Install the same build on both computers, then retry.', 'retry');
    throw failure('runtime', 'unavailable', 'The connection closed before the remote workspace was ready. Retrying automatically.', 'retry', true);
  }
}
