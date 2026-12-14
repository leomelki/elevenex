import type { BackendResult, LeadMarkReadInput, LeadMessage, LeadMessagePage, LeadMessagesInput, LeadSendMessageInput } from '@elevenex/shared';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const message = (id: number, minutes: number, author: LeadMessage['author'], text: string, extra: Partial<LeadMessage> = {}): LeadMessage =>
  ({ id, leadId: 7, rootId: null, side: false, author, text, createdAt: ago(minutes), ...extra });

/** A small, isolated engine for the production Lead view. */
export class LeadFeedFixture {
  readonly sent: LeadSendMessageInput[] = [];
  failNextSend = false;
  readonly reads: LeadMarkReadInput[] = [];
  protected readonly rows: LeadMessage[] = [
    message(1, 52, 'user', 'Make checkout retries safe and drop the legacy coupon flow. Keep the mobile checkout working.'),
    message(2, 48, 'lead', 'I split the work into four tasks. The retry fix and checkout tests can run together. I’ll hold the docs until the API changes settle.'),
    message(3, 42, 'user', 'What happens if a customer double taps Pay?', { rootId: 2 }),
    message(4, 33, 'lead', 'Both taps reuse the same payment key. We’ll test that only one charge reaches the processor.', { rootId: 2 }),
    message(5, 20, 'lead', '**The retry fix is ready for review.** All 200 simulated retries produced a single charge. The browser test also passed with a delayed bank response.',
      { cards: { leadHandoff: { taskId: 21, ownershipVersion: 1, taskTitle: 'Idempotent payment retries', title: 'Review the retry fix', tool: 'changes' } } }),
    message(6, 15, 'user', 'How long do we keep the payment key?', { rootId: 5 }),
    message(7, 11, 'lead', 'For **24 hours** after the first request. The key stays the same across network retries.', { rootId: 5 }),
    message(8, 8, 'user', 'Let’s call that out in the docs.', { rootId: 5 }),
    message(9, 6, 'lead', 'I added the 24-hour window to the documentation task.', { rootId: 5 }),
    message(10, 4, 'lead', 'Mobile 3.2 still uses the old coupon endpoint. I’ve paused removal while we choose a migration path.', { cards: { leadDecisionIds: [31] } }),
    message(11, 3, 'user', 'What is an idempotency key?', { side: true }),
    message(12, 2, 'lead', 'It’s a unique label for a payment attempt. Sending the same request twice returns the original result without charging the customer twice.', { side: true, rootId: 11 }),
  ];
  private readonly seen = new Map<number, number>([[2, 4]]);
  constructor(readonly sideAvailable: boolean, private readonly changed: () => void) {}

  seed(rows: readonly LeadMessage[]): void {
    this.rows.splice(0, this.rows.length, ...rows);
    this.seen.clear();
  }

  async page(input: LeadMessagesInput): Promise<BackendResult<LeadMessagePage>> {
    const roots = this.rows.filter(row => row.rootId === null && row.leadId === input.leadId).map(row => {
      const replies = this.rows.filter(reply => reply.rootId === row.id);
      return { ...row, replyCount: replies.length, lastReplyId: replies.at(-1)?.id, lastReplyAt: replies.at(-1)?.createdAt, lastReplyPreview: replies.at(-1)?.text,
        unreadCount: replies.filter(reply => reply.author === 'lead' && reply.id > (this.seen.get(row.id) ?? 0)).length };
    });
    const root = roots.find(row => row.id === input.rootId);
    const matching = root ? this.rows.filter(row => row.rootId === root.id)
      : roots.filter(row => row.side === (input.view === 'side') && (input.view !== 'threads' || row.replyCount));
    const cursor = (row: LeadMessage) => input.view === 'threads' && !root ? row.lastReplyId ?? row.id : row.id;
    const page = matching.filter(row => !input.before || cursor(row) < input.before).sort((a, b) => cursor(a) - cursor(b));
    const messages = page.slice(-(input.limit ?? 32));
    return { ok: true, value: { messages, root, ...(page.length > messages.length ? { nextBefore: cursor(messages[0]!) } : {}),
      unreadThreads: roots.filter(item => !item.side && item.unreadCount).length, unreadSide: roots.filter(item => item.side && item.unreadCount).length,
      sideAvailable: this.sideAvailable, pendingCount: this.sent.length } };
  }

  async send(input: LeadSendMessageInput): Promise<BackendResult<LeadMessage>> {
    this.sent.push(input);
    const saved = this.rows.find(row => row.requestId === input.requestId);
    if (saved) return { ok: true, value: saved };
    if (this.failNextSend) {
      this.failNextSend = false;
      return { ok: false, error: { code: 'http', status: 409, message: 'This message could not be sent. Try again.' } };
    }
    const value = message((this.rows.at(-1)?.id ?? 0) + 1, 0, 'user', input.text, { leadId: input.leadId, rootId: input.rootId ?? null,
      delivery: 'queued', side: !!input.side, requestId: input.requestId });
    this.rows.push(value);
    this.changed();
    return { ok: true, value };
  }

  setDelivery(requestId: string, delivery: 'unconfirmed' | 'failed'): void {
    const index = this.rows.findIndex(row => row.requestId === requestId);
    if (index < 0) throw new Error('Unknown preview message.');
    this.rows[index] = { ...this.rows[index]!, delivery, error: delivery === 'failed'
      ? 'The side question timed out.' : 'The provider has not confirmed delivery.' };
    this.changed();
  }

  async mark(input: LeadMarkReadInput): Promise<BackendResult<void>> {
    this.reads.push(input);
    if (input.rootId) this.seen.set(input.rootId, input.throughId);
    return { ok: true, value: undefined };
  }
}
