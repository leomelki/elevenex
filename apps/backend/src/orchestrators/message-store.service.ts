import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  readLeadChatCards,
  readLeadMarkReadInput,
  readLeadMessagesInput,
  readLeadSendMessageInput,
  type LeadMarkReadInput,
  type LeadMessage,
  type LeadMessageCards,
  type LeadMessageDelivery as Delivery,
  type LeadMessagePage,
  type LeadMessagesInput,
  type LeadSendMessageInput,
} from '@elevenex/shared';
import {
  and,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import { isDeepStrictEqual, toUSVString } from 'node:util';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import { waitsForParallel } from './host-availability.js';
import {
  leadMessages as messages,
  leadParallelRequests as parallel,
  orchestrators as leads,
  orchestratorTurns as turns,
} from '../database/schema/index.js';

type Row = typeof messages.$inferSelect;
type Publication = LeadSendMessageInput & { cards?: LeadMessageCards };
type Correlation = { hostSessionId?: number; promptId?: string };
type PendingMessage = LeadMessage & Correlation;
const pendingStates: Delivery[] = [
  'queued',
  'dispatching',
  'accepted',
  'unconfirmed',
];
const maxPending = 100;
const pageBytes = 1024 * 1024;

function publicMessage(row: Row): LeadMessage {
  return {
    id: row.id,
    leadId: row.leadId,
    rootId: row.rootId,
    side: row.side,
    author: row.author,
    createdAt: row.createdAt,
    text: row.text,
    ...(row.requestId !== null && { requestId: row.requestId }),
    ...(row.delivery !== null && { delivery: row.delivery }),
    ...(row.error !== null && { error: row.error }),
    ...(row.cards && { cards: row.cards }),
    ...(row.rootId === null && {
      replyCount: row.replyCount,
      unreadCount: row.unreadCount,
      ...(row.lastReplyId !== null && { lastReplyId: row.lastReplyId }),
      ...(row.lastReplyAt !== null && { lastReplyAt: row.lastReplyAt }),
      ...(row.lastReplyPreview !== null && {
        lastReplyPreview: row.lastReplyPreview,
      }),
    }),
  };
}

function validate<T>(read: (raw: unknown) => T, raw: unknown): T {
  try {
    return read(raw);
  } catch {
    throw new BadRequestException('Invalid Lead message.');
  }
}

/** Even with a separately returned root, leave room for the desktop envelope. */
function checkSize(text: string, cards?: LeadMessageCards) {
  if (Buffer.byteLength(JSON.stringify({ text, cards })) > pageBytes - 16384)
    throw new BadRequestException('Lead message is too large.');
}

function messageWindow(
  db: Pick<DrizzleDB, 'select'>,
  { leadId, view, rootId, before, limit = 40 }: LeadMessagesInput,
  side: boolean,
) {
  // Latest reply IDs are unique even when several threads change in the same
  // millisecond. A thread cursor identifies that slot, not the original post.
  const threads = rootId === undefined && view === 'threads';
  const key = threads ? messages.lastReplyId : messages.id;
  const filter = and(
    eq(messages.leadId, leadId),
    eq(messages.side, side),
    rootId === undefined
      ? isNull(messages.rootId)
      : eq(messages.rootId, rootId),
    threads ? isNotNull(messages.lastReplyId) : undefined,
  );
  const page: LeadMessage[] = [];
  let bytes = 2;
  let cursor = before;
  // Bound how many large card payloads are decoded before the byte check.
  for (;;) {
    const batch = Math.min(12, limit + 1 - page.length);
    const rows = db
      .select()
      .from(messages)
      .where(and(filter, cursor === undefined ? undefined : lt(key, cursor)))
      .orderBy(desc(key))
      .limit(batch)
      .all();
    for (const row of rows) {
      const message = publicMessage(row);
      bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
      if (page.length === limit || bytes > pageBytes)
        return { messages: page.reverse(), nextBefore: cursor };
      page.push(message);
      cursor = threads ? row.lastReplyId! : row.id;
    }
    if (rows.length < batch) return { messages: page.reverse() };
  }
}

@Injectable()
export class MessageStoreService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  get(leadId: number, id: number): LeadMessage | null {
    const row = this.db
      .select()
      .from(messages)
      .where(and(eq(messages.leadId, leadId), eq(messages.id, id)))
      .get();
    return row ? publicMessage(row) : null;
  }

  /** A main request's answer is a sibling, not a reply in the thread.
   * Bind both public endpoints explicitly, even if it arrived after the
   * follow-up. Never look for the nearest Lead message by time. */
  rootAnswer(leadId: number, rootId: number): LeadMessage | undefined {
    const root = this.db
      .select({
        sessionId: messages.hostSessionId,
        promptId: messages.promptId,
        route: parallel.messageId,
        result: parallel.resultId,
        turn: turns.delivery,
      })
      .from(messages)
      .leftJoin(
        parallel,
        and(
          eq(parallel.messageId, messages.id),
          eq(parallel.leadId, leadId),
          eq(parallel.rootId, rootId),
          eq(parallel.state, 'completed'),
        ),
      )
      .leftJoin(
        turns,
        and(
          eq(turns.sessionId, messages.hostSessionId),
          eq(turns.promptId, messages.promptId),
        ),
      )
      .where(
        and(
          eq(messages.id, rootId),
          eq(messages.leadId, leadId),
          isNull(messages.rootId),
          eq(messages.author, 'user'),
          eq(messages.side, false),
          eq(messages.delivery, 'completed'),
        ),
      )
      .get();
    if (!root) return;
    const { turn, sessionId, promptId } = root;
    if (
      !root.route &&
      (!turn?.completed ||
        turn.wakeId ||
        turn.messageId !== rootId ||
        turn.leadId !== leadId ||
        !sessionId ||
        !promptId)
    )
      return;
    const id = root.route ? root.result : turn?.resultMessageId;
    if (!id || id <= rootId) return;
    const row = this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.id, id),
          eq(messages.leadId, leadId),
          eq(messages.author, 'lead'),
          eq(messages.side, false),
          isNull(messages.rootId),
          root.route
            ? undefined
            : and(
                eq(messages.hostSessionId, sessionId!),
                eq(messages.promptId, promptId!),
              ),
        ),
      )
      .get();
    if (row)
      return { ...publicMessage(row), response: { sourceMessageId: rootId } };
  }

  private root(leadId: number, rootId: number, side?: boolean) {
    const root = this.get(leadId, rootId);
    if (
      !root ||
      root.rootId !== null ||
      (side !== undefined && side !== root.side)
    )
      throw new NotFoundException('Lead thread not found.');
    return root;
  }

  private requireLead(leadId: number) {
    if (
      !this.db
        .select({ id: leads.id })
        .from(leads)
        .where(eq(leads.id, leadId))
        .get()
    )
      throw new NotFoundException('Lead not found.');
  }

  send(input: LeadSendMessageInput): LeadMessage {
    return this.append(validate(readLeadSendMessageInput, input), 'user');
  }

  seed(leadId: number, text: string): LeadMessage {
    // The desktop checks the seed on every page. Only take a writer lock on
    // a miss, then check again in append in case another connection won.
    const goal = this.db
      .select()
      .from(messages)
      .where(and(eq(messages.leadId, leadId), isNull(messages.requestId)))
      .get();
    if (goal?.text === text) return publicMessage(goal);
    return this.append({ leadId, text }, 'user');
  }

  publish(input: Publication): LeadMessage {
    if (
      typeof input.requestId !== 'string' ||
      !input.requestId.trim() ||
      input.requestId.length > 128 ||
      (input.side !== undefined && typeof input.side !== 'boolean') ||
      (input.rootId !== undefined &&
        (!Number.isSafeInteger(input.rootId) || input.rootId < 1))
    )
      throw new BadRequestException('Invalid Lead publication.');
    const cards =
      input.cards === undefined
        ? undefined
        : validate(readLeadChatCards, input.cards);
    return this.append({ ...input, cards }, 'lead');
  }

  private append(
    input: Omit<Publication, 'requestId'> & { requestId?: string },
    author: LeadMessage['author'],
  ): LeadMessage {
    const { leadId, requestId, rootId, cards } = input;
    if (
      !Number.isSafeInteger(leadId) ||
      leadId < 1 ||
      (requestId !== undefined && toUSVString(requestId) !== requestId) ||
      typeof input.text !== 'string' ||
      input.text.length > 64000 ||
      (!input.text.trim() && !Object.keys(cards ?? {}).length)
    )
      throw new BadRequestException('Invalid Lead message.');
    // A provider excerpt can end in half of a surrogate pair. Compare retries
    // against the same Unicode text that SQLite will return.
    const text = toUSVString(input.text);
    checkSize(text, cards);

    // Take the writer lock before checking the request. A concurrent retry sees
    // either the entire commit (including the root summary), or nothing.
    return this.db.transaction(
      (tx) => {
        this.requireLead(leadId);
        const side =
          rootId === undefined
            ? (input.side ?? false)
            : this.root(leadId, rootId, input.side).side;
        const saved = tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.leadId, leadId),
              eq(messages.author, author),
              requestId === undefined
                ? isNull(messages.requestId)
                : eq(messages.requestId, requestId),
            ),
          )
          .get();
        if (saved) {
          if (
            saved.text !== text ||
            saved.rootId !== (rootId ?? null) ||
            saved.side !== side ||
            (cards &&
              !isDeepStrictEqual({ ...saved.cards, ...cards }, saved.cards))
          )
            throw new ConflictException(
              'Request ID already used with different inputs.',
            );
          return publicMessage(saved);
        }

        const queued = author === 'user' && requestId !== undefined;
        if (queued && this.pendingCount(leadId, side) >= maxPending)
          throw new ConflictException('Too many pending Lead messages.');
        const row = tx
          .insert(messages)
          .values({
            leadId,
            rootId,
            side,
            author,
            text,
            requestId,
            cards,
            delivery: queued
              ? 'queued'
              : author === 'user'
                ? 'completed'
                : null,
          })
          .returning()
          .get();
        if (rootId !== undefined)
          tx.update(messages)
            .set({
              lastReplyId: row.id,
              lastReplyAt: row.createdAt,
              lastReplyPreview: row.text.slice(0, 500),
              replyCount: sql`${messages.replyCount} + 1`,
              unreadCount:
                author === 'lead'
                  ? sql`${messages.unreadCount} + 1`
                  : undefined,
            })
            .where(and(eq(messages.leadId, leadId), eq(messages.id, rootId)))
            .run();
        return publicMessage(row);
      },
      { behavior: 'immediate' },
    );
  }

  page(input: LeadMessagesInput): LeadMessagePage {
    const query = validate(readLeadMessagesInput, input);
    const { leadId, view, rootId } = query;
    return this.db.transaction((tx) => {
      this.requireLead(leadId);
      const root =
        rootId === undefined
          ? undefined
          : this.root(
              leadId,
              rootId,
              view === undefined ? undefined : view === 'side',
            );
      const side = root?.side ?? view === 'side';
      const unread = (lane: boolean) =>
        tx
          .select({ n: count() })
          .from(messages)
          .where(
            and(
              eq(messages.leadId, leadId),
              eq(messages.side, lane),
              sql`${messages.unreadCount} > 0`,
            ),
          )
          .get()!.n;
      return {
        ...messageWindow(tx, query, side),
        ...(root && { root }),
        unreadThreads: unread(false),
        unreadSide: unread(true),
        sideAvailable: false,
        pendingCount: this.pendingCount(leadId, side),
      };
    });
  }

  markRead(input: LeadMarkReadInput): void {
    const { leadId, rootId, throughId } = validate(
      readLeadMarkReadInput,
      input,
    );
    this.db.transaction(
      (tx) => {
        const through = this.get(leadId, throughId);
        if (!through) throw new NotFoundException('Lead message not found.');
        if (rootId === undefined) {
          if (through.side || through.rootId !== null)
            throw new BadRequestException('Expected a main post.');
          tx.update(leads)
            .set({
              messagesReadThroughId: sql`max(coalesce(${leads.messagesReadThroughId},0),${throughId})`,
            })
            .where(eq(leads.id, leadId))
            .run();
          return;
        }

        const root = this.root(leadId, rootId, through.side);
        if (through.id !== root.id && through.rootId !== root.id)
          throw new BadRequestException('Expected a message in this thread.');
        // A delayed acknowledgement cannot hide newer replies or revive older ones.
        const remaining = tx
          .select({ n: count() })
          .from(messages)
          .where(
            and(
              eq(messages.leadId, leadId),
              eq(messages.side, root.side),
              eq(messages.rootId, root.id),
              eq(messages.author, 'lead'),
              gt(messages.id, throughId),
            ),
          );
        tx.update(messages)
          .set({
            readThroughId: throughId,
            unreadCount: sql`(${remaining})`,
          })
          .where(
            and(
              eq(messages.leadId, leadId),
              eq(messages.id, root.id),
              sql`coalesce(${messages.readThroughId},0) < ${throughId}`,
            ),
          )
          .run();
      },
      { behavior: 'immediate' },
    );
  }

  next(leadId: number, side = false): LeadMessage | null {
    const row = this.db
      .select(getTableColumns(messages))
      .from(messages)
      .leftJoin(parallel, eq(parallel.messageId, messages.id))
      .where(
        and(
          isNull(parallel.messageId),
          eq(messages.leadId, leadId),
          eq(messages.side, side),
          eq(messages.delivery, 'queued'),
        ),
      )
      .orderBy(messages.id)
      .limit(1)
      .get();
    if (row && !side && waitsForParallel(this.db, leadId, row)) return null;
    return row ? publicMessage(row) : null;
  }

  pending(leadId: number, side = false): PendingMessage[] {
    return (
      this.db
        .select(getTableColumns(messages))
        .from(messages)
        .leftJoin(parallel, eq(parallel.messageId, messages.id))
        .where(
          and(
            isNull(parallel.messageId),
            eq(messages.leadId, leadId),
            eq(messages.side, side),
            inArray(messages.delivery, pendingStates),
          ),
        )
        .limit(maxPending)
        .all()
        // ORDER BY id across multiple states would scan the lane's entire history
        // for an empty queue. Let SQLite seek each state, then sort at most 100.
        .sort((a, b) => a.id - b.id)
        .map((row) => ({
          ...publicMessage(row),
          ...(row.hostSessionId !== null && {
            hostSessionId: row.hostSessionId,
          }),
          ...(row.promptId !== null && { promptId: row.promptId }),
        }))
    );
  }

  private pendingCount(leadId: number, side: boolean) {
    return this.db
      .select({ n: count() })
      .from(messages)
      .leftJoin(parallel, eq(parallel.messageId, messages.id))
      .where(
        and(
          // A retired session's unresolved receipt can still be checked
          // explicitly, but it does not occupy admission capacity.
          or(isNull(parallel.messageId), ne(parallel.state, 'unconfirmed')),
          eq(messages.leadId, leadId),
          eq(messages.side, side),
          inArray(messages.delivery, pendingStates),
        ),
      )
      .get()!.n;
  }

  transition(
    leadId: number,
    id: number,
    from: readonly Delivery[],
    to: Delivery,
    meta: Correlation & { error?: string } = {},
  ): boolean {
    // An uncertain acceptance may be reconciled, but never dispatched again.
    if (to === 'queued') return false;
    const allowed = from.filter(
      (state) =>
        pendingStates.includes(state) &&
        (to !== 'dispatching' || state === 'queued'),
    );
    if (!allowed.length) return false;
    return (
      this.db
        .update(messages)
        .set({
          delivery: to,
          hostSessionId: meta.hostSessionId,
          promptId: meta.promptId,
          error: meta.error?.slice(0, 1000) ?? null,
        })
        .where(
          and(
            eq(messages.leadId, leadId),
            eq(messages.id, id),
            inArray(messages.delivery, allowed),
          ),
        )
        .run().changes === 1
    );
  }

  addCards(leadId: number, id: number, cards: LeadMessageCards): void {
    this.db.transaction(
      (tx) => {
        const row = this.get(leadId, id);
        if (!row || row.author !== 'lead' || row.side)
          throw new NotFoundException('Lead post not found.');
        const merged = { ...row.cards, ...validate(readLeadChatCards, cards) };
        checkSize(row.text, merged);
        tx.update(messages)
          .set({ cards: merged })
          .where(and(eq(messages.leadId, leadId), eq(messages.id, id)))
          .run();
      },
      { behavior: 'immediate' },
    );
  }
}
