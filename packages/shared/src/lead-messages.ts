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
export const readLeadMessagesInput = record({
  ...target,
  view: optional(view),
  before: optional(id),
  limit: optional(integer(1, 100)),
});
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
  if (!value.text.trim() && (value.author === 'user' || !value.cards || !Object.keys(value.cards).length))
    throw new TypeError('Empty Lead message.');
  return value;
}

export const readLeadMessagePage = record({
  /** Oldest first. nextBefore is the exclusive cursor for older entries. */
  messages: list(readLeadMessage, 100),
  root: optional(readLeadMessage),
  nextBefore: optional(id),
  unreadThreads: count,
  unreadSide: count,
  sideAvailable: bool,
  pendingCount: count,
});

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
