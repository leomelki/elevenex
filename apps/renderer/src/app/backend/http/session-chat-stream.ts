import { SESSION_CHAT_STREAM_FRAME_BYTES, type BackendApi, type BackendClientError, type SessionChatWatch } from '@elevenex/shared';
import { chatCacheProof, chatId, requestId } from '@elevenex/shared/backend-http';
import type { HttpClient } from './client';
import { followEvents, pause } from './event-stream';
import { chatEventId, parseChatStreamPage } from './session-chat-stream-reader';
import { BackendRequestError, invalidResponse } from './transport';

type Receiver = Parameters<BackendApi['sessionChatStream']>[2];

function validateWatch({ taskId, sessionId, watchId, after, known }: SessionChatWatch): SessionChatWatch {
  if (after !== undefined && !chatEventId(after)) throw invalidResponse();
  return { taskId: chatId(taskId), sessionId: chatId(sessionId), watchId: requestId(watchId), after, known: chatCacheProof(known, after === undefined) };
}

const NOT_APPLIED: BackendClientError = { code: 'unavailable', message: 'The conversation stopped receiving updates. Refresh to reconnect.' };

export function sessionChatStream(
  client: HttpClient, scope: string, input: SessionChatWatch, receive: Receiver,
): ReturnType<BackendApi['sessionChatStream']> {
  let watch: SessionChatWatch;
  try { watch = validateWatch(input); }
  catch {
    return { started: Promise.resolve({ ok: false, error: invalidResponse().detail }), close() {} };
  }
  const lease = client.openStream(scope, 'chat');
  if (!lease.ok) return { started: Promise.resolve(lease), close() {} };
  const { signal, close } = lease.value;
  const { watchId, taskId, sessionId } = watch;
  const target = { scopeId: scope, watchId, taskId, sessionId };
  let after = watch.after, delivery = 0, first = true;

  /** The store has 45 seconds, or as long as the stream lives. */
  async function applied(application: boolean | Promise<boolean>): Promise<boolean> {
    if (typeof application === 'boolean') return application;
    const waiting = new AbortController();
    const late = pause(AbortSignal.any([signal, waiting.signal]), 45_000).then(() => false);
    return Promise.race([application, late]).catch(() => false).finally(() => waiting.abort());
  }

  void followEvents(lease.value, {
    limit: SESSION_CHAT_STREAM_FRAME_BYTES,
    request: () => {
      first = true;
      const known = watch.known && !after ? '?known=' + encodeURIComponent(watch.known) : '';
      return { path: `/api/desktop-workspace/tasks/${taskId}/sessions/${sessionId}/chat/events${known}`, after };
    },
    async received(frame) {
      const page = parseChatStreamPage(frame, watch, after, first);
      // An unconfirmed append cannot safely be replayed to the same store.
      const accepted = await applied(receive({ ...target, type: 'page', delivery: ++delivery, page }));
      if (!accepted) throw new BackendRequestError(NOT_APPLIED);
      after = page.cursor;
      first = false;
      return page.events.length > 0;
    },
    interrupted: () => receive({ ...target, type: 'reconnecting' }),
    refusal: status => status === 410 ? 'This conversation was archived.'
      : status === 404 ? 'The selected conversation is unavailable.'
      : 'Could not open the conversation stream.',
  }).then(error => {
    if (error) void receive({ ...target, type: 'closed', error });
  }).finally(close);
  return { started: Promise.resolve({ ok: true, value: { accepted: true } }), close };
}
