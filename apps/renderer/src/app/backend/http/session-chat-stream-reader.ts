import type { SessionChatWatch } from '@elevenex/shared';
import { chatObject, parseChatPageWindow, parseChatState } from '@elevenex/shared/backend-http';
import type { EventFrame } from './event-stream';
import { invalidResponse } from './transport';

export function chatEventId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9-]{36}:\d{1,12}:\d{1,12}$/.test(value);
}

export function parseChatStreamPage(frame: EventFrame, watch: SessionChatWatch, after?: string, first = true) {
  if (frame.event !== 'chat' || !chatEventId(frame.id) || frame.id === after) throw invalidResponse();
  let payload: unknown;
  try { payload = JSON.parse(frame.data); }
  catch { throw invalidResponse(); }
  const raw = chatObject(payload);
  if (raw['after'] !== (after ?? null)) throw invalidResponse();
  const data = chatObject(raw['page']);
  const page = parseChatPageWindow(data, watch.taskId, watch.sessionId, !after, after ? undefined : watch.known);
  if (page.cursor !== frame.id || page.next !== null ||
      (page.reset ? page.events.length !== 0 : !after || page.items.length !== 0 || page.leadingPrompt !== undefined))
    throw invalidResponse();
  if (after) {
    const [previousFeed, previousSequence, previousHistory] = after.split(':');
    const [feed, sequence, history] = frame.id.split(':');
    if ((feed === previousFeed && Number(sequence) <= Number(previousSequence)) ||
        (!page.reset && (feed !== previousFeed || history !== previousHistory)))
      throw invalidResponse();
  }
  const ids = new Set<string>();
  for (const item of page.items) {
    if (ids.has(item.id)) throw invalidResponse();
    ids.add(item.id);
  }
  for (const event of page.events) {
    if (event.type === 'delta' && !event.text) throw invalidResponse();
    const id = event.type === 'item' ? event.item.id : event.id;
    if (ids.has(id)) throw invalidResponse();
    ids.add(id);
  }
  const state = first || page.reset || data['state'] !== undefined ? parseChatState(data['state'], page.sessionId, page.taskId) : undefined;
  return { ...page, ...(state ? { state } : {}) };
}
