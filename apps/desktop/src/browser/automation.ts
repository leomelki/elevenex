import { browserCodeCommand } from '@elevenex/browser-agent';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { BackendClient } from '../backend-client/client';
import { backendOperationUrl, BackendRequestError, type BackendEndpoint } from '../backend-client/transport';
import { browserId, record, taskId } from './validation';
import type { DesktopBrowserHost as TaskBrowser } from './host';

const LONGEST = 512 * 1024, SILENCE = 30_000, AT_ONCE = 8;

/** Runs the code of agents in the browser that is open, for as long as it is. The
 * engine hands every job over once, over one connection. What was running when
 * that ends is stopped, and nothing is ever run again. */
export class BrowserAutomation {
  /** The engine knows this browser by it when the connection is a new one. */
  private readonly name = randomUUID();
  private current: TaskBrowser | null = null;
  private lifetime = new AbortController();
  constructor(private readonly windowId: number, private readonly client: BackendClient) {}

  select(task: TaskBrowser): void {
    if (this.current === task) return;
    if (this.current) this.deactivate(this.current);
    this.current = task;
    this.lifetime = new AbortController();
    void this.serve(task, this.lifetime.signal);
  }
  deactivate(task: TaskBrowser): void {
    if (this.current !== task) return;
    this.current = null;
    this.lifetime.abort();
    task.suspend();
  }
  dispose(): void {
    this.current = null;
    this.lifetime.abort();
  }

  private async serve(task: TaskBrowser, signal: AbortSignal): Promise<void> {
    for (let failures = 0; !signal.aborted; failures++) {
      const started = performance.now();
      const ended = await this.client.execute(this.windowId, task.scopeId, null, false, (endpoint, over) => work(endpoint, task, this.name, over), null, signal);
      if (signal.aborted) return;
      // The task has no browser any more, or never had one.
      if (ended.ok || (ended.error.code === 'http' && (ended.error.status === 404 || ended.error.status === 409))) {
        this.deactivate(task);
        task.destroy();
        return;
      }
      task.revoke();
      if (this.client.state(this.windowId).scope?.id !== task.scopeId) { this.dispose(); return; }
      if (performance.now() - started > 10_000) failures = 0;
      await delay(Math.min(5000, 250 * 2 ** failures), undefined, { signal }).catch(() => undefined);
    }
  }
}

/** Resolves when the engine says goodbye, rejects when the connection is lost. */
function work(endpoint: BackendEndpoint, task: TaskBrowser, name: string, signal: AbortSignal): Promise<void> {
  const url = backendOperationUrl(endpoint, `/api/desktop-browser/tasks/${task.taskId}/jobs?desktop=${name}`);
  url.protocol = 'ws:';
  const socket = new WebSocket(url, { headers: endpoint.headers, followRedirects: false, perMessageDeflate: false, maxPayload: LONGEST, handshakeTimeout: 10_000 });
  const running = new Map<string, AbortController>(), told = new Map<string, string>();
  const say = (message: object) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
  const report = () => {
    const requests = task.humanResults(), news = requests.filter(request => told.get(request.id) !== request.status);
    if (!news.length) return;
    for (const { id, status } of news) told.set(id, status);
    say({ type: 'requests', requests: news });
  };
  const run = (id: string, session: number, command: unknown) => {
    if (running.has(id) || running.size >= AT_ONCE) throw new Error('Too much browser code at once');
    const controller = new AbortController();
    running.set(id, controller);
    void (async () => task.code(session, browserCodeCommand(command), controller.signal))().then(
      result => say({ type: 'done', id, result }),
      (error: unknown) => say({ type: 'failed', id, ...(error instanceof Error ? { message: error.message.slice(0, 500) } : {}) }),
    ).finally(() => running.delete(id));
  };
  const receive = (text: string) => {
    const message = record(JSON.parse(text));
    if (message['type'] === 'ports') {
      const ports = message['ports'];
      if (!Array.isArray(ports) || ports.length > 32 || ports.some(port => !Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535)) throw new Error('Invalid task ports');
      task.setPorts(ports.map(Number));
      return;
    }
    const id = browserId(message['id']);
    if (message['type'] === 'cancel') running.get(id)?.abort();
    else if (message['type'] === 'run') run(id, taskId(message['sessionId']), { kind: 'code', api: 2, code: message['code'], timeoutMs: message['timeoutMs'] });
    else if (message['type'] === 'reset') run(id, taskId(message['sessionId']), { kind: 'code', api: 2, code: '', timeoutMs: 1000, reset: true });
    else throw new Error('Unknown browser job');
  };
  return new Promise((resolve, reject) => {
    let silence: ReturnType<typeof setTimeout> | undefined, unwatch: (() => void) | undefined;
    const finish = () => {
      clearTimeout(silence);
      unwatch?.();
      signal.removeEventListener('abort', abort);
      for (const controller of running.values()) controller.abort();
    };
    const lost = (error = new Error('The connection to the engine was lost')) => { finish(); reject(error); socket.terminate(); };
    const abort = () => lost();
    // The engine gives a sign of life every ten seconds.
    const heard = () => { clearTimeout(silence); silence = setTimeout(lost, SILENCE); };
    socket.on('open', () => { heard(); unwatch = task.watch(report); report(); });
    socket.on('ping', heard);
    socket.on('message', data => {
      heard();
      try { receive(Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8')); } catch (error) { lost(error instanceof Error ? error : undefined); }
    });
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      lost(new BackendRequestError({ code: 'http', status: response.statusCode ?? 500, message: 'The engine offers no browser work for this task.' }));
    });
    socket.on('error', lost);
    socket.on('close', code => {
      finish();
      if (code === 1000 || code === 1005) resolve(); else reject(new Error('The connection to the engine was lost'));
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
