import { z } from 'zod';
import { createTestDb } from '../../database/testing/create-test-db.js';
import {
  orchestratorReceipts,
  orchestratorTurns,
  projects,
  repos,
  sessions,
} from '../../database/schema/index.js';
import { orchestratorToolNames } from '../../orchestrators/host-tools.js';
import { DeltaCursorStore } from '../tool-registry/delta-cursor.store.js';
import {
  noteOrchestratorAction,
  orchestratorAuthority,
  orchestratorCatalog,
} from '../tool-registry/orchestrator-authority.js';
import type {
  ToolContext,
  ToolDefinition,
} from '../tool-registry/tool.types.js';
const tool = (name: string) => ({ name, mutates: true }) as ToolDefinition;
it.each(['replacement host', 'new turn', 'completed turn', 'same turn'])(
  'rechecks a pending ask_user against the original host and turn (%s)',
  async (change) => {
    const { db, sqlite } = createTestDb();
    try {
      const projectId = db
        .insert(projects)
        .values({ name: 'Project' })
        .returning()
        .get().id;
      const repoId = db
        .insert(repos)
        .values({ projectId, name: 'Repo', path: 'repo' })
        .returning()
        .get().id;
      const sessionId = db
        .insert(sessions)
        .values({ repoId, branchName: 'main', worktreePath: 'repo' })
        .returning()
        .get().id;
      const host = { id: 8, sessionId };
      const turn = {
        sessionId,
        promptId: 'original',
        delivery: { leadId: host.id },
        cards: {},
      };
      db.insert(orchestratorTurns).values(turn).run();
      const forSession = jest.fn().mockReturnValue(host);
      const binding = () => ({ lead: host, entry: { id: 3 } });
      const pending = jest
        .fn()
        .mockResolvedValue({ kind: 'permission', id: 'key', title: 'Allow?' });
      const raise = jest.fn().mockReturnValue({ id: 11, state: 'open' });
      const ctx = {
        agentSessionId: sessionId,
        services: {
          sessions: { emit: jest.fn() },
          orchestrators: {
            board: { db, forSession, binding },
            agents: { pending },
            decisions: { raise },
          },
        },
      } as unknown as ToolContext;
      const ask = orchestratorCatalog('lead').find(
        (t) => t.name === 'ask_user',
      )!;
      const input = z.object(ask.inputShape).parse({
        kind: 'approval',
        pendingActionKey: 'session:42:key',
        question: 'Allow?',
        options: [],
        brief: { text: 'Permission needed' },
        requestId: 'approve',
      });
      const result = ask.handler(input, ctx);
      expect(pending).toHaveBeenCalledWith(42);
      if (change === 'replacement host')
        forSession.mockReturnValue({ ...host, sessionId: sessionId + 1 });
      if (change === 'new turn')
        db.insert(orchestratorTurns)
          .values({ ...turn, promptId: 'replacement' })
          .run();
      if (change === 'completed turn')
        db.update(orchestratorTurns)
          .set({ delivery: { ...turn.delivery, completed: true } })
          .run();
      if (change === 'same turn') {
        await expect(result).resolves.toMatchObject({
          data: { decisionId: 11 },
        });
        const cards = { leadUpdate: { notable: false, events: [] } };
        db.insert(orchestratorTurns)
          .values({ ...turn, promptId: 'later', cards })
          .run();
        await ask.handler(input, ctx);
        noteOrchestratorAction(ask, ctx);
        expect(
          db
            .select()
            .from(orchestratorTurns)
            .all()
            .find((row) => row.promptId === 'later')?.cards,
        ).toEqual(cards);
        expect(raise).toHaveBeenCalledTimes(1);
        expect(raise).toHaveBeenCalledWith(
          host.id,
          expect.objectContaining({ entryId: 3, sourceSessionId: 42 }),
        );
      } else {
        await expect(result).rejects.toThrow('lead turn changed');
        expect(raise).not.toHaveBeenCalled();
        expect(db.select().from(orchestratorReceipts).all()).toEqual([]);
      }
    } finally {
      sqlite.close();
    }
  },
);

it('restricts tools at execution even when the connection has an older catalog', () => {
  let role = 'lead';
  const ctx = {
    agentSessionId: 5,
    services: {
      orchestrators: {
        callerRole: () => role,
        isCheckout: (id: number) => id === 3,
        board: {
          forSession: () => ({ id: 9, sessionId: 5, repoId: 7 }),
          binding: () => null,
        },
      },
    },
  } as unknown as ToolContext;
  expect(
    orchestratorCatalog('lead')
      .map((t) => t.name)
      .sort(),
  ).toEqual([...orchestratorToolNames].sort());
  expect(orchestratorCatalog('lead').map((t) => t.name)).not.toContain(
    'run_terminal',
  );
  for (const name of [
    'create_task',
    'resolve_action',
    'finish_task',
    'create_session',
    'run_terminal',
    'prompt_session',
  ])
    expect(() => orchestratorAuthority(tool(name), {}, ctx)).toThrow();
  expect(() =>
    orchestratorAuthority(tool('read_session'), { sessionId: 2 }, ctx),
  ).toThrow();
  expect(
    orchestratorAuthority(tool('await_session_event'), {}, ctx)?.data,
  ).toEqual({ waiting: false });
  role = 'session';
  expect(() =>
    orchestratorAuthority(tool('get_task'), { taskId: 3 }, ctx),
  ).toThrow();
  expect(() =>
    orchestratorAuthority(
      orchestratorCatalog('lead').find((t) => t.name === 'lead_board')!,
      {},
      ctx,
    ),
  ).toThrow();
});
it('passes an optional short goal title from set_plan to the plan', async () => {
  const setPlan = orchestratorCatalog('lead').find(
    (t) => t.name === 'set_plan',
  )!;
  const input = z.object(setPlan.inputShape);
  expect(input.safeParse({ entries: [], title: 'x'.repeat(61) }).success).toBe(
    false,
  );
  const args = input.parse({ entries: [], title: '  Checkout revamp ' });
  const set = jest.fn().mockReturnValue({ title: 'Checkout revamp' });
  // The handler only needs the lead lookup and plan service from the context.
  const ctx = {
    agentSessionId: 5,
    services: {
      orchestrators: {
        board: { forSession: () => ({ id: 9 }) },
        plan: { set },
      },
    },
  } as unknown as ToolContext;
  await setPlan.handler(args, ctx);
  expect(set).toHaveBeenCalledWith(9, [], undefined, 'Checkout revamp');
  await setPlan.handler(input.parse({ entries: [] }), ctx);
  expect(set).toHaveBeenLastCalledWith(9, [], undefined, undefined);
});

it('keeps independently changing board data live on repeat checks and expands on demand', async () => {
  const tool = orchestratorCatalog('lead').find(
    (t) => t.name === 'lead_board',
  )!;
  const schema = z.object(tool.inputShape);
  const owner = {
    entryKey: 'checkout',
    ownershipVersion: 4,
    taskId: 7,
    checkout: 'open',
    conversations: 2,
  };
  const live = {
    version: 3,
    sameVersion: true,
    openDecisions: [{ id: 8, question: 'Continue?' }],
    pendingQuestions: [{ sessionId: 9, key: 'approval' }],
    rules: [{ id: 1, text: 'Keep local' }],
    unprocessedEvents: [{ id: 12, summary: 'Ready to review' }],
    machineLimit: 5,
    spend: { reportedTokens: 200 },
  };
  const board = {
    ...live,
    goal: 'g'.repeat(16000),
    entries: [{ ...owner, report: 'Checks passed' }],
  };
  const readBoard = jest.fn().mockReturnValue(board);
  const ctx = {
    agentSessionId: 5,
    cursors: new DeltaCursorStore(),
    mcpSessionId: 'connection',
    services: { orchestrators: { readBoard } },
  } as unknown as ToolContext;
  const read = (options: object) =>
    tool.handler(schema.parse({ since: 3, ...options }), ctx);
  const compact = await read({ compact: true });
  expect(compact.data).toEqual({
    ...live,
    compact: true,
    goalPreview: board.goal.slice(0, 120),
    entries: [{ ...owner, hasReport: true }],
  });
  expect(JSON.stringify(compact.data).length).toBeLessThan(
    JSON.stringify(board).length / 10,
  );
  expect((await read({})).data).toEqual(board);
  expect((await read({})).data).toEqual(compact.data);
  expect((await read({ compact: false })).data).toEqual(board);
  readBoard.mockReturnValue({ ...board, goal: 'New goal' });
  expect((await read({})).data).toMatchObject({ goal: 'New goal' });
  readBoard.mockReturnValue({
    ...board,
    pendingQuestions: [],
    unprocessedEvents: [],
    machineLimit: 2,
  });
  expect((await read({ compact: true })).data).toMatchObject({
    version: 3,
    pendingQuestions: [],
    unprocessedEvents: [],
    machineLimit: 2,
  });
  const detail = { version: 3, entry: board.entries[0], conversations: [] };
  readBoard.mockReturnValue(detail);
  expect((await read({ compact: true, entryKey: 'checkout' })).data).toEqual(
    detail,
  );
  expect(readBoard).toHaveBeenLastCalledWith(5, 3, 'checkout', {});
  readBoard.mockReturnValue(board);
  expect((await read({ beforeEventId: 12 })).data).toMatchObject({
    compact: true,
    pendingQuestions: live.pendingQuestions,
  });
  expect(readBoard).toHaveBeenLastCalledWith(5, 3, undefined, {
    beforeEventId: 12,
  });
});

it('restricts public messages to the current lead, even with cached tool handles', () => {
  const callerRole = jest.fn().mockReturnValue('lead');
  const forSession = jest.fn().mockReturnValue({ id: 9, sessionId: 5 });
  const ctx = {
    agentSessionId: 5,
    services: { orchestrators: { callerRole, board: { forSession } } },
  } as unknown as ToolContext;
  for (const name of [
    'read_lead_messages',
    'post_lead_message',
    'set_lead_progress',
  ]) {
    const handle = orchestratorCatalog('lead').find(
      (tool) => tool.name === name,
    )!;
    expect(handle.requiresAgent).toBe(true);
    callerRole.mockReturnValue('lead');
    expect(orchestratorAuthority(handle, {}, ctx)).toBeUndefined();
    expect(forSession).toHaveBeenCalledWith(5);
    for (const role of ['agent', 'session'] as const) {
      callerRole.mockReturnValue(role);
      expect(orchestratorCatalog(role).some((tool) => tool.name === name)).toBe(
        false,
      );
      expect(() => orchestratorAuthority(handle, {}, ctx)).toThrow();
    }
  }
});

it('addresses one public checkpoint without echoing text or signaling a handoff', async () => {
  const progress = orchestratorCatalog('lead').find(
    (tool) => tool.name === 'set_lead_progress',
  )!;
  const schema = z.object(progress.inputShape);
  const setLeadProgress = jest.fn();
  const emit = jest.fn();
  const ctx = {
    agentSessionId: 5,
    services: { orchestrators: { setLeadProgress }, sessions: { emit } },
  } as unknown as ToolContext;
  const input = { messageId: 12, text: 'Checkout passed.' };
  for (const invalid of [
    { messageId: 0 },
    { messageId: undefined },
    { side: true },
    { text: ' ' },
    { text: 'first\nsecond' },
    { text: 'x'.repeat(241) },
  ])
    expect(schema.safeParse({ ...input, ...invalid }).success).toBe(false);
  const result = await progress.handler(schema.parse(input), ctx);
  noteOrchestratorAction(progress, ctx);
  expect(setLeadProgress).toHaveBeenCalledWith(5, 12, input.text);
  expect(result).toEqual({ data: { messageId: 12 } });
  expect(emit).not.toHaveBeenCalled();
  expect(progress.invalidatesNavigation).toBe(false);
});

it('requires explicit publication targets and forwards the same idempotency key without echoing text', async () => {
  const post = orchestratorCatalog('lead').find(
    (tool) => tool.name === 'post_lead_message',
  )!;
  const schema = z.object(post.inputShape);
  const postLeadMessage = jest.fn().mockReturnValue({ id: 7, rootId: 3 });
  const ctx = {
    agentSessionId: 5,
    services: { orchestrators: { postLeadMessage } },
  } as unknown as ToolContext;
  const args = { text: 'Ready to review', requestId: 'reply-1' };
  expect(schema.safeParse(args).success).toBe(false);
  expect(
    schema.safeParse({ ...args, destination: 'main', side: true }).success,
  ).toBe(false);
  for (const target of [
    { destination: 'thread' },
    { destination: 'main', rootId: 3 },
  ])
    expect(() =>
      post.handler(schema.parse({ ...args, ...target }), ctx),
    ).toThrow();
  expect(postLeadMessage).not.toHaveBeenCalled();
  const result = await post.handler(
    schema.parse({
      ...args,
      destination: 'thread',
      rootId: 3,
      leadId: 123,
    }),
    ctx,
  );
  expect(postLeadMessage).toHaveBeenCalledWith(5, { ...args, rootId: 3 });
  expect(result.data).toEqual({ id: 7, rootId: 3 });
  await post.handler(
    schema.parse({ ...args, requestId: 'new', destination: 'main' }),
    ctx,
  );
  expect(postLeadMessage).toHaveBeenLastCalledWith(5, {
    text: args.text,
    requestId: 'new',
    rootId: undefined,
  });
});

it('pages public messages and retrieves long replies without disclosing private metadata or adjacent posts', async () => {
  const read = orchestratorCatalog('lead').find(
    (tool) => tool.name === 'read_lead_messages',
  )!;
  const schema = z.object(read.inputShape);
  const reply = {
    id: 9,
    leadId: 7,
    rootId: 2,
    side: false,
    text: 'a'.repeat(500) + 'b'.repeat(6000) + 'tail',
    requestId: 'private',
    createdAt: '2026-03-01',
    author: 'user',
  };
  const page = {
    messages: [reply],
    nextBefore: 9,
    unreadSide: 4,
    sideAvailable: true,
  };
  const readLeadMessages = jest.fn().mockReturnValue(page);
  const ctx = {
    agentSessionId: 5,
    services: { orchestrators: { readLeadMessages } },
  } as unknown as ToolContext;
  for (const bad of [
    { side: true },
    { view: 'side' },
    { limit: 101 },
    { rootId: -1 },
  ])
    expect(schema.safeParse(bad).success).toBe(false);
  const get = (args: object) =>
    read.handler(schema.parse({ rootId: 2, ...args }), ctx);
  const result = await get({ before: 12 });
  expect(readLeadMessages).toHaveBeenCalledWith(5, {
    view: undefined,
    rootId: 2,
    before: 12,
    limit: 6,
  });
  expect(result.data).toMatchObject({
    messages: [{ id: 9, nextOffset: 500 }],
    nextBefore: 9,
  });
  expect(JSON.stringify(result)).not.toMatch(/side|private/i);
  expect((await get({ messageId: 9, offset: 500 })).data).toMatchObject({
    id: 9,
    nextOffset: 6500,
  });
  expect(readLeadMessages).toHaveBeenLastCalledWith(5, {
    view: undefined,
    rootId: 2,
    before: 10,
    limit: 1,
  });
  expect((await get({ messageId: 9, offset: 6500 })).data).toMatchObject({
    id: 9,
    text: 'tail',
  });
  expect(() => get({ messageId: 10 })).toThrow();
  readLeadMessages.mockReturnValue({ messages: [{ ...reply, side: true }] });
  expect(() => get({})).toThrow();
});
