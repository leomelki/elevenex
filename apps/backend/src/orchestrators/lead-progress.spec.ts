import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as schema from '../database/schema/index.js';
import { createTestDb } from '../database/testing/create-test-db.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { bindOrchestratorTurn, latestLeadTurn } from './chat-records.js';
import { setLeadProgress } from './lead-progress.js';
import { LeadPublications } from './lead-publications.service.js';
import { MessageStoreService } from './message-store.service.js';

function setup() {
  const { db, sqlite } = createTestDb();
  const projectId = db
    .insert(schema.projects)
    .values({ name: 'Test' })
    .returning()
    .get().id;
  const repoId = db
    .insert(schema.repos)
    .values({ projectId, name: 'App', path: 'app' })
    .returning()
    .get().id;
  const sessionId = db
    .insert(schema.sessions)
    .values({ repoId, branchName: 'main', worktreePath: 'app' })
    .returning()
    .get().id;
  const leadId = db
    .insert(schema.orchestrators)
    .values({
      projectId,
      repoId,
      sessionId,
      requestId: 'lead',
      fingerprint: 'lead',
      title: 'Checkout',
      goal: 'Verify checkout',
      autonomy: 'ask',
      leadAgent: { provider: 'codex' },
      taskPreset: { provider: 'codex' },
    })
    .returning()
    .get().id;
  const board = new OrchestratorBoard(db);
  const messages = new MessageStoreService(db);
  const root = messages.seed(leadId, 'Verify checkout');
  const source = messages.send({
    leadId,
    rootId: root.id,
    requestId: 'reply',
    text: 'Check mobile too',
  });
  const token = randomUUID();
  const bind = () => {
    messages.transition(leadId, source.id, ['queued'], 'dispatching', {
      hostSessionId: sessionId,
      promptId: 'claim:' + token,
    });
    bindOrchestratorTurn(
      db,
      sessionId,
      'native',
      '[Elevenex lead message ' + token + ']',
    );
  };
  const update = (text: string) =>
    setLeadProgress(board, sessionId, source.id, text);
  const turn = () => latestLeadTurn(db, sessionId)!;
  return {
    db,
    sqlite,
    board,
    messages,
    leadId,
    sessionId,
    root,
    source,
    bind,
    update,
    turn,
  };
}

describe('public Lead progress', () => {
  let f: ReturnType<typeof setup>;
  beforeEach(() => {
    f = setup();
  });
  afterEach(() => f.sqlite.close());

  it('replaces only the accepted human turn’s checkpoint and leaves identical updates unchanged', () => {
    f.bind();
    const before = f.db.select().from(schema.leadMessages).all();
    expect(f.update('Desktop passed.')).toBe(f.leadId);
    const first = f.turn();
    expect(f.update('Desktop passed.')).toBeUndefined();
    expect(f.turn()).toEqual(first);
    expect(f.update('Mobile passed. Checking retries.')).toBe(f.leadId);
    const updatedAt = f.turn().delivery?.publicProgress?.updatedAt;
    expect(Date.parse(updatedAt ?? '')).not.toBeNaN();
    expect(f.turn().delivery).toEqual({
      leadId: f.leadId,
      messageId: f.source.id,
      publicProgress: {
        text: 'Mobile passed. Checking retries.',
        updatedAt,
      },
    });
    expect(f.turn().cards).toEqual({});
    expect(f.db.select().from(schema.leadMessages).all()).toEqual(before);
    expect(f.db.select().from(schema.orchestratorBriefs).all()).toEqual([]);
    expect(f.db.select().from(schema.sessionCompletionNotices).all()).toEqual(
      [],
    );
    expect(f.board.row(f.leadId).messagesReadThroughId).toBeNull();
  });

  it.each([
    { turnInterrupted: true },
    { sessionId: null },
    { state: 'paused' },
  ] as const)('rejects progress after a host change %j', (change) => {
    f.bind();
    f.db
      .update(schema.orchestrators)
      .set(change)
      .where(eq(schema.orchestrators.id, f.leadId))
      .run();
    expect(() => f.update('Late update')).toThrow();
    expect(f.turn().delivery?.publicProgress).toBeUndefined();
  });

  it('never promotes a checkpoint to a final when the host returns no answer', () => {
    f.bind();
    f.update('Checking retries.');
    const navigation = new NavigationEventsService();
    try {
      const publications = new LeadPublications(
        f.board,
        f.messages,
        navigation,
      );
      expect(publications.finish(f.turn(), undefined)).toBe(true);
      expect(f.messages.get(f.leadId, f.source.id)?.delivery).toBe('failed');
      expect(f.db.select().from(schema.leadMessages).all()).toHaveLength(2);
      expect(f.turn().delivery?.publicProgress).toBeUndefined();
      expect(() => f.update('Late update')).toThrow();
    } finally {
      navigation.onModuleDestroy();
    }
  });

  it('rejects unbound calls, the thread root and a late tool response from a previous turn', () => {
    expect(() => f.update('Unbound')).toThrow();
    f.bind();
    expect(() =>
      setLeadProgress(f.board, f.sessionId, f.root.id, 'Wrong source'),
    ).toThrow();
    bindOrchestratorTurn(f.db, f.sessionId, 'next', 'Another prompt');
    const before = f.db.select().from(schema.orchestratorTurns).all();
    expect(() => f.update('Late update')).toThrow();
    expect(f.db.select().from(schema.orchestratorTurns).all()).toEqual(before);
  });

  it.each([
    { completed: true },
    { wakeId: 'wake' },
    { postId: 99 },
    { syncingAt: '2026-03-01T10:00:00Z' },
    { leadId: 99 },
  ])('refuses inactive or mismatched delivery %j', (change) => {
    f.bind();
    const turn = f.turn();
    f.db
      .update(schema.orchestratorTurns)
      .set({ delivery: { ...turn.delivery!, ...change } })
      .where(eq(schema.orchestratorTurns.id, turn.id))
      .run();
    expect(() => f.update('Invalid')).toThrow();
    expect(f.turn().delivery?.publicProgress).toBeUndefined();
  });

  it.each([
    { side: true },
    { author: 'lead' },
    { delivery: 'unconfirmed' },
    { hostSessionId: 99 },
    { promptId: 'other' },
  ] as const)('rejects a changed source %j', (change) => {
    f.bind();
    f.db
      .update(schema.leadMessages)
      .set({ ...change, rootId: null })
      .where(eq(schema.leadMessages.id, f.source.id))
      .run();
    expect(() => f.update('Invalid')).toThrow();
    expect(f.turn().delivery?.publicProgress).toBeUndefined();
  });
});
