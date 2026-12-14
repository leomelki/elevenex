import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { readLeadMessagePage } from '@elevenex/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { join } from 'node:path';
import * as schema from '../database/schema/index.js';
import { createTestDb } from '../database/testing/create-test-db.js';
import { MessageStoreService } from './message-store.service.js';

function setup() {
  const { db, sqlite } = createTestDb();
  const project = db
    .insert(schema.projects)
    .values({ name: 'Test' })
    .returning()
    .get();
  const repo = db
    .insert(schema.repos)
    .values({ name: 'App', path: 'app', projectId: project.id })
    .returning()
    .get();
  const create = (requestId: string) =>
    db
      .insert(schema.orchestrators)
      .values({
        projectId: project.id,
        repoId: repo.id,
        title: 'Build',
        goal: 'Build it',
        requestId,
        fingerprint: requestId,
        autonomy: 'auto',
        leadAgent: { provider: 'codex' },
        taskPreset: { provider: 'codex' },
      })
      .returning()
      .get().id;
  const leadId = create('first');
  const otherId = create('other');
  const store = new MessageStoreService(db);
  const post = (text: string, rootId?: number) =>
    store.publish({ leadId, text, requestId: text, rootId });
  return { db, sqlite, leadId, otherId, store, post };
}

describe('MessageStoreService', () => {
  let fixture: ReturnType<typeof setup>;
  beforeEach(() => {
    fixture = setup();
  });
  afterEach(() => fixture.sqlite.close());

  it('keeps main posts, side questions, replies and queue counts in their own lanes', () => {
    const { leadId, otherId, store, post } = fixture;
    const goal = store.seed(leadId, 'Build it');
    expect(store.seed(leadId, 'Build it')).toEqual(goal);
    expect(goal).toMatchObject({
      author: 'user',
      rootId: null,
      delivery: 'completed',
    });
    expect(store.next(leadId)).toBeNull();

    const update = post('Plan');
    const question = store.send({
      leadId,
      text: 'Private',
      requestId: 'side',
      side: true,
    });
    const answer = post('Side answer', question.id);
    const followup = store.send({
      leadId,
      rootId: question.id,
      text: 'More',
      requestId: 'more',
    });
    const reply = post('Public answer', update.id);
    store.publish({ leadId: otherId, requestId: 'Plan', text: 'Other lead' });

    const main = store.page({ leadId });
    expect(readLeadMessagePage(main)).toEqual(main);
    expect(main.messages.map((m) => m.id)).toEqual([goal.id, update.id]);
    expect(main).toMatchObject({
      unreadThreads: 1,
      unreadSide: 1,
      pendingCount: 0,
    });
    expect(JSON.stringify(main)).not.toContain('Side answer');
    expect(
      store.page({ leadId, view: 'threads' }).messages.map((m) => m.id),
    ).toEqual([update.id]);
    expect(store.page({ leadId, rootId: update.id }).messages).toEqual([reply]);
    expect(store.page({ leadId, view: 'side' })).toMatchObject({
      messages: [
        {
          id: question.id,
          replyCount: 2,
          unreadCount: 1,
          lastReplyPreview: 'More',
        },
      ],
      pendingCount: 2,
    });
    expect(store.page({ leadId, rootId: question.id })).toMatchObject({
      root: { id: question.id, side: true },
      messages: [answer, followup],
    });
    expect(followup.side).toBe(true);
    expect(store.pending(leadId)).toEqual([]);
    expect(store.next(leadId, true)?.id).toBe(question.id);
    expect(store.pending(leadId, true).map((m) => m.id)).toEqual([
      question.id,
      followup.id,
    ]);
  });

  it('rejects mismatched lanes, cross-Lead reads and writes, and nested threads', () => {
    const { leadId, otherId, store, post } = fixture;
    const root = post('Public');
    const reply = post('Reply', root.id);
    const side = store.send({
      leadId,
      text: 'Private',
      requestId: 'q',
      side: true,
    });
    expect(store.get(otherId, root.id)).toBeNull();
    expect(() => store.page({ leadId: 9999 })).toThrow(NotFoundException);
    expect(() => store.page({ leadId: otherId, rootId: root.id })).toThrow(
      NotFoundException,
    );
    expect(() => store.page({ leadId, rootId: reply.id })).toThrow(
      NotFoundException,
    );
    for (const view of ['main', 'threads'] as const)
      expect(() => store.page({ leadId, view, rootId: side.id })).toThrow(
        NotFoundException,
      );
    expect(() => store.page({ leadId, view: 'side', rootId: root.id })).toThrow(
      NotFoundException,
    );
    for (const target of [
      { leadId: otherId, rootId: root.id },
      { leadId, rootId: reply.id },
      { leadId, rootId: root.id, side: true },
      { leadId, rootId: side.id, side: false },
    ]) {
      const input = { ...target, requestId: 'blocked', text: 'No' };
      expect(() => store.send(input)).toThrow(NotFoundException);
      expect(() => store.publish(input)).toThrow(NotFoundException);
    }
    expect(() =>
      store.addCards(otherId, root.id, { leadDecisionIds: [1] }),
    ).toThrow(NotFoundException);
    expect(store.transition(otherId, side.id, ['queued'], 'dispatching')).toBe(
      false,
    );
    expect(store.get(leadId, root.id)?.replyCount).toBe(1);
  });

  it('paginates by latest reply for threads, by message ID for posts and replies', () => {
    const { leadId, store, post } = fixture;
    const a = post('A'),
      b = post('B'),
      c = post('C'),
      d = post('D');
    const first = post('First', a.id);
    post('Second', c.id);
    const third = post('Third', b.id);
    const fourth = post('Fourth', a.id);
    const newest = store.page({ leadId, view: 'threads', limit: 2 });
    expect(newest.messages).toMatchObject([
      { id: b.id, lastReplyId: third.id },
      {
        id: a.id,
        replyCount: 2,
        unreadCount: 2,
        lastReplyAt: fourth.createdAt,
        lastReplyPreview: fourth.text,
      },
    ]);
    expect(newest.nextBefore).toBe(third.id);
    const older = store.page({
      leadId,
      view: 'threads',
      before: newest.nextBefore,
      limit: 2,
    });
    expect(older.messages.map((m) => m.id)).toEqual([c.id]);
    expect(older.nextBefore).toBeUndefined();
    const main = store.page({ leadId, limit: 2 });
    expect(main.messages.map((m) => m.id)).toEqual([c.id, d.id]);
    expect(main.nextBefore).toBe(c.id);
    expect(
      store.page({ leadId, before: main.nextBefore }).messages.map((m) => m.id),
    ).toEqual([a.id, b.id]);
    const latest = store.page({ leadId, rootId: a.id, limit: 1 });
    expect(latest.messages).toEqual([fourth]);
    expect(latest.nextBefore).toBe(fourth.id);
    expect(
      store.page({ leadId, rootId: a.id, before: latest.nextBefore }).messages,
    ).toEqual([first]);
  });

  it('advances read positions monotonically and counts only unread Lead replies', () => {
    const { leadId, otherId, store, post, db } = fixture;
    const root = post('Main');
    const first = post('First', root.id);
    const own = store.send({
      leadId,
      requestId: 'mine',
      text: 'Mine',
      rootId: root.id,
    });
    const last = post('Last', root.id);
    const another = post('Next');
    const other = post('Another', another.id);
    const side = store.send({
      leadId,
      requestId: 'side',
      text: 'Side',
      side: true,
    });
    const answer = post('Answer', side.id);
    expect(store.page({ leadId })).toMatchObject({
      unreadThreads: 2,
      unreadSide: 1,
    });
    store.markRead({ leadId, throughId: another.id });
    store.markRead({ leadId, throughId: root.id });
    expect(
      db
        .select()
        .from(schema.orchestrators)
        .where(eq(schema.orchestrators.id, leadId))
        .get()?.messagesReadThroughId,
    ).toBe(another.id);
    expect(store.get(leadId, root.id)?.unreadCount).toBe(2);

    const mark = (throughId: number) =>
      store.markRead({ leadId, rootId: root.id, throughId });
    mark(own.id);
    mark(root.id);
    expect(store.get(leadId, root.id)?.unreadCount).toBe(1);
    expect(() => mark(other.id)).toThrow(BadRequestException);
    expect(() => mark(answer.id)).toThrow(NotFoundException);
    expect(() =>
      store.markRead({ leadId: otherId, throughId: first.id }),
    ).toThrow(NotFoundException);
    expect(() => store.markRead({ leadId, throughId: side.id })).toThrow(
      BadRequestException,
    );
    expect(() => store.markRead({ leadId, throughId: last.id })).toThrow(
      BadRequestException,
    );
    mark(last.id);
    mark(first.id);
    expect(store.page({ leadId })).toMatchObject({
      unreadThreads: 1,
      unreadSide: 1,
    });
    store.markRead({ leadId, rootId: side.id, throughId: answer.id });
    expect(store.page({ leadId })).toMatchObject({
      unreadThreads: 1,
      unreadSide: 0,
    });
    post('New', root.id);
    expect(store.get(leadId, root.id)?.unreadCount).toBe(1);
  });

  it('survives reconnection, rejects conflicting retries and claims a dispatch only once', async () => {
    const { leadId, sqlite, post } = fixture;
    const rootId = post('Topic').id;
    const file = join(process.env.ELEVENEX_DATA_ROOT!, 'lead-delivery.db');
    await sqlite.backup(file);
    const first = new Database(file);
    const second = new Database(file);
    try {
      const sender = new MessageStoreService(drizzle(first, { schema }));
      const other = new MessageStoreService(drizzle(second, { schema }));
      const input = { leadId, rootId, requestId: 'request', text: 'Prompt' };
      const message = sender.send(input);
      const id = message.id;
      expect(other.send({ ...input, side: false })).toEqual(message);
      expect(other.get(leadId, rootId)?.replyCount).toBe(1);
      expect(() => other.send({ ...input, text: 'Different' })).toThrow(
        ConflictException,
      );
      expect(() => other.send({ ...input, rootId: undefined })).toThrow(
        ConflictException,
      );
      expect(() =>
        other.send({ ...input, rootId: undefined, side: true }),
      ).toThrow(ConflictException);
      expect(sender.next(leadId)).toEqual(message);
      expect(other.next(leadId)).toEqual(message);

      expect(
        sender.transition(leadId, id, ['queued'], 'dispatching', {
          hostSessionId: 7,
        }),
      ).toBe(true);
      expect(
        other.transition(leadId, id, ['queued'], 'dispatching', {
          hostSessionId: 9,
        }),
      ).toBe(false);
      expect(
        sender.transition(leadId, id, ['dispatching'], 'unconfirmed', {
          error: 'Lost connection',
        }),
      ).toBe(true);
      first.close();
      expect(other.send(input)).toMatchObject({
        id,
        delivery: 'unconfirmed',
        error: 'Lost connection',
      });
      expect(other.pending(leadId)).toMatchObject([{ id, hostSessionId: 7 }]);
      expect(other.next(leadId)).toBeNull();
      expect(other.transition(leadId, id, ['unconfirmed'], 'queued')).toBe(
        false,
      );
      expect(other.transition(leadId, id, ['unconfirmed'], 'dispatching')).toBe(
        false,
      );
      expect(
        other.transition(leadId, id, ['unconfirmed'], 'accepted', {
          promptId: 'native',
        }),
      ).toBe(true);
      expect(other.pending(leadId)).toMatchObject([
        { id, delivery: 'accepted', hostSessionId: 7, promptId: 'native' },
      ]);
      expect(other.get(leadId, id)).not.toHaveProperty('hostSessionId');
      expect(other.get(leadId, id)).not.toHaveProperty('error');
      expect(other.page({ leadId, rootId }).messages[0]).not.toHaveProperty(
        'promptId',
      );
      expect(other.transition(leadId, id, ['accepted'], 'completed')).toBe(
        true,
      );
      expect(
        other.transition(leadId, id, ['accepted', 'completed'], 'failed'),
      ).toBe(false);
      expect(other.send(input)).toMatchObject({ id, delivery: 'completed' });
      expect(other.pending(leadId)).toEqual([]);
      expect(other.next(leadId)).toBeNull();
    } finally {
      if (first.open) first.close();
      second.close();
    }
  });

  it('rolls back a reply and completion together if the enclosing publication fails', () => {
    const { db, leadId, store } = fixture;
    const question = store.send({
      leadId,
      requestId: 'ask',
      text: 'Question',
      side: true,
    });
    const answer = {
      leadId,
      rootId: question.id,
      requestId: 'answer',
      text: 'Answer',
      side: true,
    };
    expect(
      store.transition(leadId, question.id, ['queued'], 'dispatching'),
    ).toBe(true);
    expect(() =>
      db.transaction(() => {
        store.transition(leadId, question.id, ['dispatching'], 'completed');
        store.publish(answer);
        throw new Error('Abort');
      }),
    ).toThrow('Abort');
    expect(store.get(leadId, question.id)).toMatchObject({
      delivery: 'dispatching',
      replyCount: 0,
      unreadCount: 0,
    });
    expect(store.page({ leadId, rootId: question.id }).messages).toEqual([]);
    const response = store.publish(answer);
    expect(store.publish(answer)).toEqual(response);
    expect(store.get(leadId, question.id)).toMatchObject({
      replyCount: 1,
      unreadCount: 1,
    });
    db.delete(schema.orchestrators)
      .where(eq(schema.orchestrators.id, leadId))
      .run();
    expect(store.get(leadId, question.id)).toBeNull();
    expect(store.get(leadId, response.id)).toBeNull();
  });

  it('validates input bounds and preserves public cards on deterministic posts', () => {
    const { leadId, store } = fixture;
    const input = { leadId, text: 'Question', requestId: 'a' };
    for (const invalid of [
      { text: ' ' },
      { text: 'x'.repeat(16001) },
      { requestId: '' },
      { rootId: 0 },
    ])
      expect(() => store.send({ ...input, ...invalid })).toThrow(
        BadRequestException,
      );
    expect(() => store.page({ leadId, limit: 101 })).toThrow(
      BadRequestException,
    );
    expect(() => store.page({ leadId, before: -1 })).toThrow(
      BadRequestException,
    );
    expect(() => store.publish({ ...input, text: '' })).toThrow(
      BadRequestException,
    );
    expect(() => store.publish({ ...input, text: 'x'.repeat(64001) })).toThrow(
      BadRequestException,
    );
    expect(() =>
      store.publish({ ...input, cards: { leadDecisionIds: [-1] } }),
    ).toThrow(BadRequestException);
    const user = store.send(input);
    const card = { ...input, text: '', cards: { leadDecisionIds: [8] } };
    const published = store.publish(card);
    expect(published.id).not.toBe(user.id);
    store.addCards(leadId, published.id, {
      leadContinuation: { fromSessionId: 3 },
    });
    expect(store.publish(card)).toMatchObject({
      id: published.id,
      cards: { leadDecisionIds: [8], leadContinuation: { fromSessionId: 3 } },
    });
    expect(() => store.addCards(leadId, user.id, card.cards)).toThrow(
      NotFoundException,
    );
    expect(() => store.publish(input)).toThrow(ConflictException);
    expect(() =>
      store.publish({ ...card, cards: { leadDecisionIds: [9] } }),
    ).toThrow(ConflictException);
    const page = store.page({ leadId });
    expect(readLeadMessagePage(page)).toEqual(page);
    expect(page.messages).toHaveLength(2);
  });

  it('caps the serialized message array while leaving a usable keyset cursor', () => {
    const { leadId, store } = fixture;
    const ids = Array.from(
      { length: 10 },
      (_, index) =>
        store.publish({
          leadId,
          requestId: String(index),
          text: '界'.repeat(64000),
        }).id,
    );
    const page = store.page({ leadId, limit: 100 });
    expect(
      Buffer.byteLength(JSON.stringify(page.messages)),
    ).toBeLessThanOrEqual(1024 * 1024);
    expect(page.nextBefore).toBe(page.messages[0].id);
    const older = store.page({ leadId, limit: 100, before: page.nextBefore });
    expect([...older.messages, ...page.messages].map((m) => m.id)).toEqual(ids);
  });

  it('bounds pending work per lane and still admits retries at capacity', () => {
    const { leadId, store } = fixture;
    const input = { leadId, text: 'Pending', requestId: '0' };
    const first = store.send(input);
    for (let i = 1; i < 100; ++i)
      store.send({ ...input, requestId: String(i) });
    expect(() => store.send({ ...input, requestId: 'excess' })).toThrow(
      ConflictException,
    );
    expect(store.send(input)).toEqual(first);
    expect(store.send({ ...input, requestId: 'side', side: true }).side).toBe(
      true,
    );
    expect(store.pending(leadId)).toHaveLength(100);
    const full = store.page({ leadId, limit: 100 });
    expect(full.messages).toEqual(store.pending(leadId));
    expect(full.nextBefore).toBeUndefined();
    expect(
      store.transition(leadId, first.id, ['queued'], 'failed', {
        error: 'x'.repeat(1100),
      }),
    ).toBe(true);
    expect(store.send(input).error).toHaveLength(1000);
    expect(store.send({ ...input, requestId: 'excess' }).delivery).toBe(
      'queued',
    );
    expect(store.next(leadId)?.requestId).toBe('1');
  });
});
