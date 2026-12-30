import { taskTerminalService, type BackendResult, type TaskTerminalService } from '@elevenex/shared';
import { handleForWindow, type TrustedSender } from '../ipc';
import type { RemoteManager } from '../remote/manager';
import type { BackendClient } from './client';
import { generation, integer, keys, object, terminalsPath } from './terminal-validation';
import { requestBackendJson } from './transport';

/** The local port that leads to a service on another machine. */
async function forwarded(remote: RemoteManager, window: number, { host, port }: TaskTerminalService, signal: AbortSignal): Promise<number> {
  const find = () => remote.snapshot(window).forwards.find(forward => forward.remotePort === port);
  const existing = find();
  if (!existing) await remote.addForward(window, { remotePort: port, localPort: 0, label: `Terminal :${port}` }, host);
  else if (!await remote.targetForward(window, existing.id, host) && ['unavailable', 'conflict', 'stopped'].includes(existing.phase))
    // Only this explicit user action retries a failed saved listener.
    await remote.retryForward(window, existing.id);
  return new Promise<number>((resolve, reject) => {
    const finish = (result: number | Error) => {
      clearTimeout(timer);
      stop();
      signal.removeEventListener('abort', cancelled);
      if (typeof result === 'number') resolve(result); else reject(result);
    };
    const cancelled = () => finish(new Error('Opening the port was cancelled.'));
    const check = () => {
      const forward = find();
      // The port that was really allocated counts, not the one asked for.
      if (forward?.phase === 'listening' && forward.boundPort) finish(forward.boundPort);
      else if (forward && ['conflict', 'unavailable', 'stopped'].includes(forward.phase)) finish(new Error('The service forward is unavailable.'));
    };
    const timer = setTimeout(() => finish(new Error('Port forwarding timed out.')), 10_000);
    const stop = remote.subscribe(changed => { if (changed === window) check(); });
    signal.addEventListener('abort', cancelled, { once: true });
    if (signal.aborted) cancelled(); else check();
  });
}

/** Opens or copies the address of a port that the engine says is one of the terminal's. */
export function registerTerminalPorts(
  client: BackendClient, remote: RemoteManager, trusted: TrustedSender,
  open: (url: string) => Promise<void>, copy: (url: string) => void,
): () => void {
  const register = (channel: 'task-terminal:open-port' | 'task-terminal:copy-port', use: (url: string) => Promise<void> | void) =>
    handleForWindow(channel, trusted, (window, scope, raw): Promise<BackendResult<{ readonly url: string }>> => {
      const value = object(raw);
      keys(value, ['taskId', 'terminalId', 'port']);
      const port = integer(value['port'], 1, 65535);
      const path = `${terminalsPath(integer(value['taskId'], 1), integer(value['terminalId'], 1))}/service?port=${port}`;
      return client.execute(window, generation(scope), channel + path, false, async (endpoint, signal) => {
        const look = async () => taskTerminalService(await requestBackendJson(endpoint, { path, limit: 4096 }, signal));
        let service = await look(), authority = service.host.includes(':') ? `[${service.host}]:${port}` : `${service.host}:${port}`;
        if (client.state(window).scope?.environment.kind === 'remote') {
          authority = '127.0.0.1:' + await forwarded(remote, window, service, signal);
          // Setting up a forward can take seconds, and the service may be another by now.
          const { host } = service;
          service = await look();
          if (service.host !== host) throw new Error('The service address changed while forwarding.');
        }
        signal.throwIfAborted();
        const url = new URL(service.path, `${service.protocol}://${authority}`);
        if (url.host !== new URL(`${service.protocol}://${authority}`).host) throw new Error('Invalid service address.');
        await use(url.href);
        return { url: url.href };
      }, 25_000);
    });
  const stopOpen = register('task-terminal:open-port', open), stopCopy = register('task-terminal:copy-port', copy);
  return () => { stopOpen(); stopCopy(); };
}
