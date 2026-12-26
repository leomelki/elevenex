import type { BackendApi, BackendClientError, SessionChatStreamEvent, SessionChatWatch } from '@elevenex/shared';
import { chatCacheProof, chatId, requestId } from '@elevenex/shared/backend-http';
import type { HttpClient } from './client';
import { chatEventId, parseChatStreamPage, readChatEventFrames } from './session-chat-stream-reader';
import { BackendRequestError, invalidResponse, type HttpTransport } from './transport';

type Receiver = Parameters<BackendApi['sessionChatStream']>[2];

function validateWatch({ taskId, sessionId, watchId, loadingMode, after, opening, known }: SessionChatWatch): SessionChatWatch {
  if ((opening !== undefined && (opening !== true || after !== undefined || loadingMode !== 'progressive')) ||
      (loadingMode !== 'window' && loadingMode !== 'progressive') ||
      (after !== undefined && !chatEventId(after))) throw invalidResponse();
  return {
    taskId: chatId(taskId), sessionId: chatId(sessionId), watchId: requestId(watchId),
    loadingMode, after, opening, known: chatCacheProof(known, opening),
  };
}

export function sessionChatStream(
  client: HttpClient, scope: string, input: SessionChatWatch, receive: Receiver,
): ReturnType<BackendApi['sessionChatStream']> {
  let watch: SessionChatWatch;
  try { watch = validateWatch(input); }
  catch {
    return { started: Promise.resolve({ ok: false, error: invalidResponse().detail }), close() {} };
  }
  const lease = client.openStream(scope);
  if (!lease.ok) return { started: Promise.resolve(lease), close() {} };
  const { transport, remote, signal, close } = lease.value;
  const { watchId, taskId, sessionId } = watch;
  const connection = new SessionChatConnection(scope, watch, transport, remote, signal,
    packet => receive({ scopeId: scope, watchId, taskId, sessionId, ...packet }));
  void connection.run().then(close, close);
  return { started: Promise.resolve({ ok: true, value: { accepted: true } }), close };
}

// Both retry waits and pending store applications must end immediately on navigation.
function wait(signal: AbortSignal, ms: number, application?: Promise<boolean>): Promise<boolean> {
  return new Promise(resolve => {
    const abort = () => finish(false);
    const finish = (accepted: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(accepted);
    };
    const timer = setTimeout(abort, ms);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void application?.then(finish, abort);
  });
}

type ChatStreamPacket =
  | Pick<Extract<SessionChatStreamEvent, { type: 'page' }>, 'type' | 'delivery' | 'page'>
  | { readonly type: 'reconnecting' }
  | { readonly type: 'closed'; readonly error: BackendClientError };

const TRANSPORT_ERROR: BackendClientError = { code: 'transport', message: 'The conversation connection was interrupted.' };
const APPLY_ERROR: BackendClientError = { code: 'unavailable', message: 'The conversation stopped receiving updates. Refresh to reconnect.' };

function canReconnect(error: BackendClientError): boolean {
  return error.code === 'transport' || error.code === 'timeout' ||
    (error.code === 'http' && (error.status === 408 || error.status === 429 || (error.status ?? 0) >= 500));
}

class SessionChatConnection {
  private after: string | undefined;
  private delivery = 0;
  private reconnecting = false;
  private failures = 0;

  constructor(
    private readonly scopeId: string,
    private readonly watch: SessionChatWatch,
    private readonly transport: HttpTransport,
    private readonly remote: boolean,
    private readonly signal: AbortSignal,
    private readonly emit: (packet: ChatStreamPacket) => boolean | Promise<boolean>,
  ) {
    this.after = watch.after;
  }

  async run(): Promise<void> {
    const { signal } = this;
    while (!signal.aborted) {
      const began = Date.now();
      let error = TRANSPORT_ERROR;
      try {
        await this.consume();
      } catch (issue) {
        if (issue instanceof BackendRequestError) error = issue.detail;
      }
      if (signal.aborted) return;
      if (!canReconnect(error)) {
        await this.emit({ type: 'closed', error });
        return;
      }
      if (!this.reconnecting) {
        this.reconnecting = true;
        await this.emit({ type: 'reconnecting' });
      }
      // An accepted connection that closes immediately can still be failing.
      // Reset backoff on actual output or sustained liveness.
      if (Date.now() - began >= 15_000) this.failures = 0;
      const ceiling = Math.min(15_000, 400 * 2 ** Math.min(this.failures++, 6));
      await wait(signal, Math.round(ceiling * (0.5 + Math.random() * 0.5)));
    }
  }

  private async consume(): Promise<void> {
    const { transport, signal: leaseSignal } = this;
    const { taskId, sessionId, loadingMode } = this.watch;
    const connection = new AbortController();
    const signal = AbortSignal.any([leaseSignal, connection.signal]);
    const query = new URLSearchParams({ loadingMode });
    if (this.watch.opening && !this.after) query.set('opening', '1');
    if (this.watch.known && !this.after) query.set('known', this.watch.known);
    const url = transport.baseUrl(this.scopeId, crypto.randomUUID()) + `/api/desktop-workspace/tasks/${taskId}/sessions/${sessionId}/chat/events?${query}`;
    let response: Response | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    // A multi-megabyte opening can take minutes on a slow link. A silent
    // connection still fails promptly, and heartbeats alone cannot hold it forever.
    const deadline = setTimeout(() => connection.abort(), this.remote ? 180_000 : 45_000);
    const watchIdle = (ms = 40_000) => {
      clearTimeout(idle);
      idle = setTimeout(() => connection.abort(), ms);
    };
    try {
      watchIdle(this.remote ? 30_000 : 15_000);
      response = await transport.fetch(url, {
        headers: { Accept: 'text/event-stream', ...(this.after ? { 'Last-Event-ID': this.after } : {}) },
        method: 'GET', signal, referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store', credentials: 'omit',
      });
      if (signal.aborted) return;
      if (response.status !== 200) {
        throw new BackendRequestError({ code: 'http', status: response.status, message:
          response.status === 410 ? 'This conversation was archived.'
            : response.status === 404 ? 'The selected conversation is unavailable.'
            : 'Could not open the conversation stream.',
        });
      }
      if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream')
        throw invalidResponse();
      watchIdle();
      let first = true;
      for await (const frame of readChatEventFrames(response.body, watchIdle)) {
        clearTimeout(deadline);
        clearTimeout(idle);
        if (signal.aborted) return;
        const page = parseChatStreamPage(frame, this.watch, this.after, first);
        // An unconfirmed append cannot safely be replayed to the same store.
        let accepted: boolean;
        try {
          const applied = this.emit({ type: 'page', delivery: ++this.delivery, page });
          accepted = typeof applied === 'boolean' ? applied : await wait(signal, 45_000, applied);
        } catch { accepted = false; }
        if (!accepted) throw new BackendRequestError(APPLY_ERROR);
        if (signal.aborted) return;
        this.after = page.cursor;
        this.reconnecting = false;
        if (page.events.length) this.failures = 0;
        first = false;
        watchIdle();
      }
    } finally {
      clearTimeout(deadline);
      clearTimeout(idle);
      connection.abort();
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
    }
  }
}
