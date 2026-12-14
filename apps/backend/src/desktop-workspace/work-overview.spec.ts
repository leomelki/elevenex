import { BadRequestException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import {
  leadOperations,
  readWorkOverviewPage,
  type WorkOverviewQuery,
  type WorkSection,
} from '@elevenex/shared';
import { createTestDb } from '../database/testing/create-test-db.js';
import {
  desktopWorkspaceMetadata,
  projects,
  repos,
  sessions,
  workspaces,
  orchestrators,
  orchestratorPlanEntries,
  orchestratorDecisions,
  orchestratorActivity,
  orchestratorBriefs,
  orchestratorReceipts,
} from '../database/schema/index.js';
import { OrchestratorBoard } from '../orchestrators/board.service.js';
import { MessageStoreService } from '../orchestrators/message-store.service.js';
import { readWorkOverview } from './work-overview.js';
import type { WorkActivity } from './desktop-workspace-activity.service.js';

const now = '2026-12-01T10:00:00.000Z';

function fixture() {
  const { db, sqlite } = createTestDb();
  const project = (name: string) => {
    const projectId = db.insert(projects).values({ name }).returning().get().id;
    const repoId = db
      .insert(repos)
      .values({ name: name + '-repo', projectId, path: name })
      .returning()
      .get().id;
    return { projectId, repoId };
  };
  const first = project('Payments');
  const other = project('Search');
  const task = (
    name: string,
    values: Partial<typeof workspaces.$inferInsert> = {},
  ) =>
    db
      .insert(workspaces)
      .values({ name, path: '/test', repoId: first.repoId, ...values })
      .returning()
      .get().id;
  const session = (
    taskId: number,
    name: string,
    values: Partial<typeof sessions.$inferInsert> = {},
  ) =>
    db
      .insert(sessions)
      .values({
        name,
        workspaceId: taskId,
        worktreePath: '/private',
        branchName: 'b',
        repoId: first.repoId,
        createdAt: now,
        ...values,
      })
      .returning()
      .get().id;
  const lead = (
    title: string,
    values: Partial<typeof orchestrators.$inferInsert> = {},
  ) =>
    db
      .insert(orchestrators)
      .values({
        ...first,
        title,
        goal: 'not public evidence',
        requestId: title,
        fingerprint: title,
        autonomy: 'auto',
        taskPreset: { provider: 'codex' },
        leadAgent: { provider: 'codex' },
        ...values,
      })
      .returning()
      .get().id;
  const live = new Map<number, { turn: string; work: WorkActivity }>();
  const read = (input: Partial<WorkOverviewQuery> = {}) =>
    readWorkOverviewPage(
      readWorkOverview(db, { includeLeads: true, ...input }, 42, {
        transientIds: () => [...live.keys()],
        turnStatus: (row) => live.get(row.id)!.turn,
        workActivity: (row) => live.get(row.id)!.work,
      }),
    );
  const section = (
    section: WorkSection,
    input: Partial<WorkOverviewQuery> = {},
  ) => read({ section, ...input }).sections[0];
  return {
    db,
    sqlite,
    project,
    first,
    other,
    task,
    session,
    lead,
    live,
    read,
    section,
  };
}

describe('machine Work overview', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => f.sqlite.close());

  it('finds off-page nested questions, preserves working and unread, and omits hidden surfaces', () => {
    const { db, task, session, first, other, live, read, section } = f;
    const parent = task('Retry cart');
    const root = session(parent, 'Parent');
    const child = session(parent, 'Postgres', {
      parentSessionId: root,
      lastCompletionAt: now,
      hasUnreviewedCompletion: true,
    });
    const error = session(parent, 'Failed');
    const internal = task('Lead directory', { role: 'lead_checkout' });
    const invisible = task('Hidden', { repoId: other.repoId });
    db.update(projects)
      .set({ hidden: true })
      .where(eq(projects.id, other.projectId))
      .run();
    db.insert(desktopWorkspaceMetadata)
      .values({
        kind: 'project',
        resourceId: first.projectId,
        value: JSON.stringify({
          appearance: { hue: 'plum' },
          projectImage: 'private',
        }),
      })
      .run();
    for (const id of [
      child,
      session(internal, 'Host'),
      session(invisible, 'Hidden', { repoId: other.repoId }),
      session(parent, 'Temp', { isTemporary: true }),
      session(parent, 'Old', { status: 'archived' }),
    ]) {
      live.set(id, {
        turn: 'attention',
        work: {
          working: true,
          queuePaused: false,
          since: now,
          request: {
            kind: 'question',
            key: 'secret',
            question: 'Which adapter?',
            blocking: false,
          },
        },
      });
    }
    live.set(error, {
      turn: 'failed',
      work: { working: false, queuePaused: false, since: now },
    });
    const page = read();
    expect(page.revision).toBe(42);
    expect(page.sections.map((s) => s.section)).toEqual([
      'attention',
      'results',
      'progress',
      'recent',
    ]);
    expect(page.sections[0].items).toMatchObject([
      {
        key: 'session:' + child,
        title: 'Postgres',
        taskName: 'Retry cart',
        projectName: 'Payments',
        appearance: { hue: 'plum' },
        unread: true,
        working: true,
        signal: 'question',
        text: 'Which adapter?',
        blocking: false,
        destination: {
          kind: 'task',
          taskId: parent,
          sessionId: child,
          actionable: true,
        },
      },
      {
        key: 'session:' + error,
        signal: 'failed',
        destination: { actionable: false },
      },
    ]);
    expect(page.sections[1].items).toHaveLength(0);
    expect(JSON.stringify(page)).not.toMatch(/secret|private|Host|Hidden|Temp/);
    expect(
      section('attention', { projectId: other.projectId }).items,
    ).toHaveLength(0);
    expect(section('attention', { query: 'PoSTgre' }).count).toBe(1);
    live.delete(child);
    expect(section('results').items[0]).toMatchObject({
      at: now,
      signal: 'unread',
      text: null,
    });
  });

  it('keeps the oldest human asks ahead of failures through mixed-source cursor ties', () => {
    const { db, lead, task, session, live, section } = f;
    const leadId = lead('Audit', { thinking: true });
    const taskId = task('Checkouts');
    const sessionId = session(taskId, 'Migration');
    live.set(sessionId, {
      turn: 'attention',
      work: {
        working: false,
        queuePaused: false,
        since: now,
        request: {
          kind: 'permission',
          key: 'p',
          question: null,
          blocking: true,
        },
      },
    });
    const failure = task('Old failure', {
      taskState: 'failed',
      createdAt: '2021-01-01',
    });
    const passive = session(taskId, 'Pending stop');
    live.set(passive, {
      turn: 'attention',
      work: { working: false, queuePaused: false, since: '2020-01-01' },
    });
    const undated = session(taskId, 'Hook question');
    live.set(undated, {
      turn: 'attention',
      work: {
        working: false,
        queuePaused: false,
        since: null,
        request: {
          kind: 'question',
          key: null,
          question: null,
          blocking: true,
        },
      },
    });
    const ask = (createdAt: string) =>
      db
        .insert(orchestratorDecisions)
        .values({
          orchestratorId: leadId,
          kind: 'question',
          question: 'Continue?',
          options: [],
          createdAt,
        })
        .returning()
        .get().id;
    const tied = ask(now),
      oldest = ask('2024-01-01'),
      newest = ask('2026-12-02');
    const answerKeys = [
      'decision:' + oldest,
      'decision:' + tied,
      'session:' + sessionId,
      'decision:' + newest,
      'session:' + undated,
      'session:' + passive,
      'task:' + failure,
    ];
    let cursor: string | undefined;
    for (const key of answerKeys) {
      const current = section('attention', { limit: 1, cursor });
      expect(current.items.map((item) => item.key)).toEqual([key]);
      if (key.startsWith('decision:'))
        expect(current.items[0].working).toBe(true);
      cursor = current.nextCursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
    const firstPage = section('attention', { limit: 2 });
    expect(firstPage.items.map((item) => item.key)).toEqual(
      answerKeys.slice(0, 2),
    );
    const later = ask('2026-12-03');
    expect(
      section('attention', { limit: 2 }).items.map((item) => item.key),
    ).toEqual(answerKeys.slice(0, 2));
    const nextPage = section('attention', {
      limit: 2,
      cursor: firstPage.nextCursor!,
    });
    expect(nextPage.items.map((item) => item.key)).toEqual(
      answerKeys.slice(2, 4),
    );
    expect(
      section('attention', {
        limit: 4,
        cursor: nextPage.nextCursor!,
      }).items.map((item) => item.key),
    ).toEqual(['decision:' + later, ...answerKeys.slice(4)]);
  });

  it('finds sparse requests, results and name matches beyond thousands of unrelated turns', () => {
    const { task, session, first, other, sqlite, section, live } = f;
    const id = task('Legacy importer', { repoId: other.repoId });
    const ask = session(id, 'Format choice', { repoId: other.repoId });
    const answer = session(id, 'Rare public result', {
      repoId: other.repoId,
      hasUnreviewedCompletion: true,
      lastCompletionAt: now,
    });
    const old = session(id, 'Unique archive export', {
      repoId: other.repoId,
      lastCompletionAt: '2023-01-01',
    });
    const outside = task('Busy workspace');
    sqlite
      .prepare(
        `
      with recursive n(i) as (select 1 union all select i + 1 from n where i < 20000)
      insert into sessions(repo_id, workspace_id, branch_name, worktree_path, name,
        status, created_at, updated_at, last_completion_at, has_unreviewed_completion)
      select ?, ?, 'main', '/other', 'Completed ' || i, 'active', ?, ?, ?, i % 20 = 0 from n
    `,
      )
      .run(first.repoId, outside, now, now, now);
    live.set(ask, {
      turn: 'attention',
      work: {
        working: true,
        since: now,
        queuePaused: false,
        request: {
          kind: 'question',
          key: 'q',
          question: 'Use UTC?',
          blocking: false,
        },
      },
    });
    const projectId = other.projectId;
    expect(section('attention', { limit: 1 }).items).toMatchObject([
      {
        key: 'session:' + ask,
        working: true,
        text: 'Use UTC?',
        blocking: false,
      },
    ]);
    expect(section('results', { projectId, limit: 1 })).toMatchObject({
      count: 1,
      countExact: true,
      nextCursor: null,
      items: [{ key: 'session:' + answer }],
    });
    expect(
      section('recent', { query: 'ARCHIVE EXPORT', limit: 1 }).items,
    ).toMatchObject([{ key: 'session:' + old, at: '2023-01-01' }]);
    expect(section('recent', { limit: 1 }).items[0].at).toBe(now);
    expect(
      section('results', { limit: 1 }).items[0].destination.projectId,
    ).toBe(first.projectId);
  });

  it('paginates across time ties, including sessionless tasks, and searches past the first page', () => {
    const { task, session, section, other, read } = f;
    const id = task('Table', { repoId: other.repoId });
    const oldest = session(id, 'Find this one', {
      repoId: other.repoId,
      lastCompletionAt: now,
    });
    for (let n = 0; n < 55; n++)
      session(id, 'Session ' + n, {
        repoId: other.repoId,
        lastCompletionAt: n % 2 ? now : null,
      });
    const empty = task('No chat', { createdAt: now });
    const failed = task('Failed setup', { taskState: 'failed' });
    expect(section('attention').items[0].destination).toEqual({
      kind: 'task',
      projectId: f.first.projectId,
      taskId: failed,
      sessionId: null,
      actionable: false,
    });
    expect(section('recent', { query: 'find this' }).items[0].key).toBe(
      'session:' + oldest,
    );
    expect(
      section('recent', { query: 'Search-repo', limit: 3 }).items,
    ).toHaveLength(3);
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const current = section('recent', { limit: 7, cursor });
      keys.push(...current.items.map((item) => item.key));
      expect(current.count).toBeGreaterThanOrEqual(keys.length);
      if (!current.nextCursor)
        expect(current).toMatchObject({ countExact: true, count: 57 });
      if (current.nextCursor)
        expect(() =>
          section('recent', { cursor: current.nextCursor!, query: 'changed' }),
        ).toThrow(BadRequestException);
      cursor = current.nextCursor ?? undefined;
    } while (cursor && keys.length < 65);
    expect(new Set(keys).size).toBe(57);
    expect(keys).toHaveLength(57);
    expect(keys).toContain('task:' + empty);
    for (const invalid of [
      { limit: 41 },
      { cursor: 'bad' },
      { section: 'attention' as const, cursor: 'bad' },
      { query: 'x'.repeat(101) },
      { projectId: -1 },
    ])
      expect(() => read(invalid)).toThrow(BadRequestException);
  });

  it('keeps decisions independent of review, suppresses routed workers and anchors a public unread thread', () => {
    const { db, lead, task, session, live, section, read } = f;
    const leadId = lead('Lead one', { thinking: true });
    const taskId = task('API', {
      ownerOrchestratorId: leadId,
      ownershipVersion: 4,
    });
    const source = session(taskId, 'Worker');
    const entryId = db
      .insert(orchestratorPlanEntries)
      .values({
        orchestratorId: leadId,
        entryKey: 'entry',
        position: 0,
        title: 'API',
        brief: '',
        doneWhen: '',
        reportSpec: '',
        scope: [],
        after: [],
        base: 'default',
        stage: 'ready',
        taskId,
        agentSessionId: source,
        lastReport: 'private report',
      })
      .returning()
      .get().id;
    const key = 'session:' + source + ':question';
    db.insert(orchestratorActivity)
      .values({
        orchestratorId: leadId,
        sessionId: source,
        entryId,
        pendingKey: key,
        ownershipVersion: 4,
      })
      .run();
    live.set(source, {
      turn: 'attention',
      work: {
        working: false,
        queuePaused: false,
        since: now,
        request: {
          kind: 'question',
          key,
          question: 'private question',
          blocking: true,
        },
      },
    });
    expect(section('attention').count).toBe(0);
    live.set(source, {
      turn: 'attention',
      work: {
        working: false,
        queuePaused: false,
        since: now,
        request: { kind: 'permission', key, question: null, blocking: true },
      },
    });
    expect(section('attention').items).toMatchObject([
      { signal: 'permission', destination: { actionable: true } },
    ]);
    const decisionId = db
      .insert(orchestratorDecisions)
      .values({
        orchestratorId: leadId,
        kind: 'approval',
        question: 'Ship it?',
        options: [],
        entryId,
        sourceSessionId: source,
        pendingActionKey: key,
        sourceOwnerVersion: 4,
      })
      .returning()
      .get().id;
    const store = new MessageStoreService(db);
    const post = store.publish({ leadId, text: 'Root', requestId: 'post' });
    const reply = store.publish({
      leadId,
      text: 'Public reply',
      requestId: 'reply',
      rootId: post.id,
    });
    const newer = store.publish({ leadId, text: 'Seen', requestId: 'seen' });
    store.markRead({ leadId, throughId: newer.id });
    store.publish({
      leadId,
      text: 'private side',
      requestId: 'private',
      side: true,
    });
    const page = read();
    expect(page.sections[0].items).toMatchObject([
      {
        signal: 'decision',
        working: true,
        text: 'Ship it?',
        destination: { kind: 'decision', decisionId, leadId, version: 1 },
      },
    ]);
    db.delete(orchestratorActivity).run();
    expect(section('attention', { query: 'Worker' }).items).toMatchObject([
      { key: 'decision:' + decisionId },
    ]);
    expect(page.sections[1].items).toMatchObject([
      {
        signal: 'review',
        unread: true,
        working: true,
        progress: { ready: 1, total: 1 },
        text: 'Public reply',
        destination: {
          kind: 'lead',
          taskId,
          leadId,
          rootId: post.id,
          messageId: reply.id,
        },
      },
    ]);
    expect(JSON.stringify(page)).not.toContain('private');
    expect(
      read({ includeLeads: false }).sections.flatMap((row) => row.items),
    ).toEqual([]);
    db.update(orchestratorPlanEntries).set({ stage: 'closed' }).run();
    expect(section('results', { query: 'Worker' }).items[0]).toMatchObject({
      signal: 'unread',
      text: 'Public reply',
      at: reply.createdAt,
      destination: { rootId: post.id, messageId: reply.id, leadId },
    });
    store.markRead({ leadId, rootId: post.id, throughId: reply.id });
    expect(section('progress').items[0]).toMatchObject({
      text: 'Seen',
      working: true,
      unread: false,
    });
    db.update(orchestrators).set({ state: 'closed' }).run();
    expect(read().sections.flatMap((row) => row.items)).toEqual([]);
  });

  it('reads a receipt-backed walkthrough and exact latest public message across follow-ups', () => {
    const { db, lead } = f;
    const leadId = lead('Goal', { goalCompletedAt: now }),
      second = lead('Other');
    const store = new MessageStoreService(db);
    const post = store.publish({ leadId, text: 'Before', requestId: 'post' });
    const reply = store.publish({
      leadId,
      text: 'After',
      requestId: 'reply',
      rootId: post.id,
    });
    store.publish({ leadId, text: 'Hidden', requestId: 'side', side: true });
    const brief = (id: number, summary: string) =>
      db
        .insert(orchestratorBriefs)
        .values({
          orchestratorId: id,
          title: 'Goal walkthrough',
          source: 'source',
          summary,
          evidence: [],
        })
        .returning()
        .get();
    const real = brief(leadId, 'Walkthrough');
    brief(leadId, 'Spoofed title');
    const other = brief(second, 'Different Lead');
    for (const id of [real.id, other.id])
      db.insert(orchestratorReceipts)
        .values({
          key: 'finish:' + leadId + ':' + id,
          fingerprint: 'hash',
          result: { state: 'done', briefId: id },
        })
        .run();
    const detail = leadOperations.leadsGet.result(
      new OrchestratorBoard(db).detail(leadId),
    );
    expect(detail.walkthrough).toEqual({
      briefId: real.id,
      summary: real.summary,
      createdAt: real.createdAt,
    });
    expect(detail.latestPublicUpdate).toEqual({
      rootId: post.id,
      messageId: reply.id,
      text: 'After',
      createdAt: reply.createdAt,
    });
    expect(detail.goalCompletedAt).toBe(now);
  });
});
