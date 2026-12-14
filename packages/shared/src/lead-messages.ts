import { readLeadChatCards } from './lead-chat';
import {
  bool, choice, integer, list, nullable, optional, record, string, type Value,
} from './lead-contract-values';

const id = integer(1);
const count = integer(0);
const requestId = string(128, 1);
const view = choice('main', 'threads', 'side');
const delivery = choice('queued', 'dispatching', 'accepted', 'completed', 'failed', 'unconfirmed');
const target = { leadId: id, rootId: optional(id) };

/** Without a root, main and side list posts and threads lists active main
 * discussions. A root selects its replies and supplies the lane if omitted. */
const messagesInput = record({
  ...target,
  view: optional(view),
  before: optional(id),
  limit: optional(integer(1, 100)),
  /** Explicitly check one saved public receipt. Ordinary page reads never retry synchronization. */
  checkMessageId: optional(id),
});
export function readLeadMessagesInput(raw: unknown) {
  const input = messagesInput(raw);
  if (input.checkMessageId !== undefined &&
      (input.view !== 'main' || input.limit !== 1 || input.before !== input.checkMessageId + 1 ||
        (input.rootId !== undefined && input.rootId >= input.checkMessageId)))
    throw new TypeError('Invalid Lead receipt check.');
  return input;
}
export const readLeadSendMessageInput = record({
  ...target,
  requestId,
  text: string(16000, 1),
  side: optional(bool),
});
export const readLeadMarkReadInput = record({ ...target, throughId: id });

const message = record({
  id,
  leadId: id,
  rootId: nullable(id),
  side: bool,
  author: choice('user', 'lead'),
  text: string(64000),
  createdAt: string(64, 1),
  requestId: optional(requestId),
  delivery: optional(delivery),
  /** Link a public request to its answer independently of arrival order. */
  response: optional(record({
    sourceMessageId: id, resultMessageId: optional(id), taskId: optional(id),
  })),
  /** Acceptance is durable even if the host's final reply is still syncing. */
  progress: optional(record({
    phase: choice('waiting', 'active', 'syncing', 'accepted', 'unconfirmed'),
    sessionId: optional(id),
    updatedAt: optional(string(64, 1)),
    milestone: optional(string(240, 1)),
    reason: optional(string(500, 1)),
  })),
  error: optional(string(1000)),
  replyCount: optional(count),
  unreadCount: optional(count),
  /** Threads are paged by latest reply, while other views use the message id. */
  lastReplyId: optional(id),
  lastReplyAt: optional(string(64, 1)),
  lastReplyPreview: optional(string(500)),
  cards: optional(readLeadChatCards),
});

export function readLeadMessage(raw: unknown): LeadMessage {
  const value = message(raw);
  if (value.rootId !== null && value.rootId >= value.id)
    throw new TypeError('Invalid Lead reply target.');
  const link = value.response;
  if (link) {
    if (value.side) throw new TypeError('Invalid Lead response lane.');
    if (value.author === 'user') {
      if (link.sourceMessageId !== value.id || (link.resultMessageId !== undefined &&
          (value.delivery !== 'completed' || link.resultMessageId <= value.id)))
        throw new TypeError('Invalid Lead response target.');
    } else if (link.resultMessageId !== undefined || value.delivery !== undefined ||
        link.sourceMessageId >= value.id || (value.rootId !== null && link.sourceMessageId <= value.rootId))
      throw new TypeError('Invalid Lead response source.');
  }
  if (value.progress && (value.side || value.author !== 'user' ||
      (value.progress.phase === 'waiting'
        ? value.delivery !== 'queued' && value.delivery !== 'dispatching'
        : value.delivery !== (value.progress.phase === 'unconfirmed' ? 'unconfirmed' : 'accepted')) ||
      (value.progress.milestone !== undefined && value.progress.phase !== 'active') ||
      (value.progress.updatedAt !== undefined && !Number.isFinite(Date.parse(value.progress.updatedAt)))))
    throw new TypeError('Invalid Lead delivery progress.');
  if (!value.text.trim() && (value.author === 'user' || !value.cards || !Object.keys(value.cards).length))
    throw new TypeError('Empty Lead message.');
  return value;
}

const page = record({
  /** Oldest first. nextBefore is the exclusive cursor for older entries. */
  messages: list(readLeadMessage, 100),
  root: optional(readLeadMessage),
  nextBefore: optional(id),
  unreadThreads: count,
  unreadSide: count,
  sideAvailable: bool,
  pendingCount: count,
});

export function readLeadMessagePage(raw: unknown) {
  const value = page(raw);
  // One side of a pair may be outside the page. Where both are present the
  // exact source and result must agree, irrespective of later replies.
  const rows = new Map(value.messages.map(row => [row.id, row]));
  if (value.root) rows.set(value.root.id, value.root);
  for (const row of rows.values()) {
    if (!row.response) continue;
    const { sourceMessageId, resultMessageId } = row.response;
    const peerId = row.author === 'lead' ? sourceMessageId : resultMessageId;
    if (peerId === undefined) continue;
    const peer = rows.get(peerId);
    if (peer && (peer.author === row.author || peer.leadId !== row.leadId || peer.rootId !== row.rootId ||
        peer.response?.sourceMessageId !== sourceMessageId ||
        (row.author === 'lead' && peer.response.resultMessageId !== row.id)))
      throw new TypeError('Mismatched Lead response.');
  }
  return value;
}

const readReceipt = record({ accepted: bool });
export function readLeadMarkReadResult(raw: unknown): void {
  if (!readReceipt(raw).accepted)
    throw new TypeError('Lead read position was not accepted.');
}

export type LeadMessagesInput = Value<typeof readLeadMessagesInput>;
export type LeadSendMessageInput = Value<typeof readLeadSendMessageInput>;
export type LeadMarkReadInput = Value<typeof readLeadMarkReadInput>;
export type LeadMessageView = Value<typeof view>;
export type LeadMessageDelivery = Value<typeof delivery>;
export type LeadMessageCards = Value<typeof readLeadChatCards>;
export type LeadMessage = Value<typeof message>;
export type LeadMessagePage = Value<typeof readLeadMessagePage>;
