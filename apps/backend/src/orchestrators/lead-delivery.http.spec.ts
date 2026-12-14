import { EventEmitter, once } from 'node:events';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import {
  readLeadMessage,
  readLeadMessagePage,
  type LeadSendMessageInput,
} from '@elevenex/shared';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import type { AgentPromptOptions } from '../agent-runtime/agent-runtime.types.js';
import { localDesktopAccess } from '../config/desktop-access.js';
import { DRIZZLE } from '../database/database.provider.js';
import { createTestDb } from '../database/testing/create-test-db.js';
import {
  leadMessages,
  leadParallelRequests,
  orchestrators,
  projects,
  repos,
  sessions,
  workspaces,
} from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { OrchestratorActivity } from './activity.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorHealth } from './health.service.js';
import { LeadDispatchService } from './lead-dispatch.service.js';
import { LeadParallelService } from './lead-parallel.service.js';
import { LeadPublications } from './lead-publications.service.js';
import { MessageStoreService } from './message-store.service.js';
import { OrchestratorsController } from './orchestrators.controller.js';
import { OrchestratorsService } from './orchestrators.service.js';
import { OrchestratorPlan } from './plan.service.js';
import { SideDelivery } from './side-delivery.service.js';

/** Drive the real guarded handlers and both dispatchers. Hold the provider
 * promises independently so overlap is observable without wall-clock sleeps. */
async function setup() {
  const { db, sqlite } = createTestDb();
  const projectId = db
    .insert(projects)
    .values({ name: 'Example' })
    .returning()
    .get().id;
  const repoId = db
    .insert(repos)
    .values({ name: 'App', projectId, path: 'example' })
    .returning()
    .get().id;
  const workspaceId = db
    .insert(workspaces)
    .values({
      repoId,
      name: 'Lead',
      role: 'lead_checkout',
      checkoutMode: 'directory',
      path: 'lead',
    })
    .returning()
    .get().id;
  const primaryId = db
    .insert(sessions)
    .values({
      repoId,
      workspaceId,
      status: 'active',
      branchName: '',
      worktreePath: 'lead',
      activeAgentProvider: 'codex',
      agentSelection: {
        provider: 'codex',
        model: 'selected',
        reasoningEffort: 'high',
      },
    })
    .returning()
    .get().id;
  const create = (name: string, host?: number) =>
    db
      .insert(orchestrators)
      .values({
        title: name,
        goal: name,
        requestId: name,
        fingerprint: name,
        autonomy: 'ask',
        repoId,
        projectId,
        sessionId: host,
        checkoutWorkspaceId: host ? workspaceId : null,
        taskPreset: { provider: 'codex' },
        leadAgent: { provider: 'codex' },
      })
      .returning()
      .get().id;
  const leadId = create('One goal', primaryId);
  const foreignId = create('Another goal');
  const active = new Set<number>();
  const events = new EventEmitter();
  const calls: {
    id: number;
    prompt: string;
    finish: (text: string) => void;
  }[] = [];
  const runtime = Object.assign(new EventEmitter(), {
    info: { id: 'codex', capabilities: {} },
    getRuntimeState: (id: number) => {
      const state = active.has(id) ? 'running' : 'idle';
      return Promise.resolve({
        sessionId: id,
        runPhase: state,
        sessionState: state,
      });
    },
    getHistory: jest.fn(() => Promise.resolve([])),
    submitPrompt: (
      id: number,
      prompt: string,
      _title: unknown,
      _images: unknown,
      options: AgentPromptOptions,
    ) => {
      if (active.has(id) || options.preferSteering || options.queue)
        throw new Error('Expected a separate run in a free session.');
      options.beforeDispatch?.('running');
      const promptId = 'prompt-' + calls.length;
      active.add(id);
      options.onAccepted?.('running');
      const item = {
        id: promptId,
        kind: 'user',
        content: prompt,
        timestamp: new Date().toISOString(),
      };
      runtime.emit('event', {
        type: 'message_start',
        payload: { sessionId: id, item },
      });
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      calls.push({
        id,
        prompt,
        finish: (text) => {
          active.delete(id);
          options.onTurnFinal?.(promptId, text);
          runtime.emit('event', {
            type: 'complete',
            payload: { sessionId: id },
          });
          release();
        },
      });
      events.emit('run');
      return options.waitForCompletion === false ? Promise.resolve() : done;
    },
  });
  const lifecycle = Object.assign(new EventEmitter(), {
    assertSessionWorkspaceLinked: () => Promise.resolve(),
    delegationHandoffs: { outbox: { ready: () => [] } },
    start: (id: number) => {
      db.update(sessions)
        .set({ status: 'active' })
        .where(eq(sessions.id, id))
        .run();
      return Promise.resolve({ success: true });
    },
    delete: (id: number) => {
      db.delete(sessions).where(eq(sessions.id, id)).run();
      return Promise.resolve();
    },
  });
  const module = await Test.createTestingModule({
    controllers: [OrchestratorsController],
    providers: [
      { provide: DRIZZLE, useValue: db },
      { provide: SessionsService, useValue: lifecycle },
      {
        provide: AgentRuntimeRegistryService,
        useValue: {
          listProviders: () => [runtime.info],
          getProvider: () => runtime,
        },
      },
      {
        provide: SideDelivery,
        useValue: {
          available: () => true,
          recover: () => undefined,
          start: () => undefined,
        },
      },
      OrchestratorsService,
      OrchestratorBoard,
      OrchestratorActivity,
      OrchestratorDecisions,
      OrchestratorHealth,
      OrchestratorPlan,
      LeadDispatchService,
      LeadParallelService,
      LeadPublications,
      MessageStoreService,
      NavigationEventsService,
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const app = module.createNestApplication();
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  const url = (await app.getUrl()) + '/api/desktop-workspace/orchestrators/';
  const store = app.get(MessageStoreService);
  const root = store.seed(leadId, 'One goal');
  const foreign = store.seed(foreignId, 'Another goal');
  const side = store.publish({
    leadId,
    side: true,
    requestId: 'side',
    text: 'Private side question',
  });
  const request = async (
    operation: string,
    input: unknown,
    version = true,
    viewer = true,
  ) => {
    const response = await fetch(url + operation, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(viewer && { 'x-elevenex-code-access': localDesktopAccess()! }),
      },
      body: JSON.stringify({
        input,
        ...(version && { leadResponseVersion: 1 }),
      }),
    });
    const value: unknown = await response.json();
    return { status: response.status, value };
  };
  const send = async (
    input: Omit<LeadSendMessageInput, 'leadId'>,
    version = true,
  ) =>
    readLeadMessage(
      (await request('leadSendMessage', { leadId, ...input }, version)).value,
    );
  const page = async (rootId?: number) =>
    readLeadMessagePage(
      (await request('leadMessages', { leadId, rootId, view: 'main' })).value,
    );
  const run = async (index: number) => {
    const signal = AbortSignal.timeout(3000);
    while (!calls[index]) {
      try {
        await once(events, 'run', { signal });
      } catch {
        const rows = store
          .page({ leadId })
          .messages.map((row) => [row.id, row.delivery]);
        throw new Error(
          `Missing provider run ${index + 1}; deliveries ${JSON.stringify(rows)}`,
        );
      }
    }
    return calls[index];
  };
  return {
    leadId,
    primaryId,
    root,
    side,
    foreign,
    active,
    runtime,
    lifecycle,
    calls,
    db,
    plan: app.get(OrchestratorPlan),
    decisions: app.get(OrchestratorDecisions),
    board: app.get(OrchestratorBoard),
    request,
    send,
    page,
    run,
    async close() {
      await app.close();
      sqlite.close();
    },
  };
}

describe('Lead delivery over the authenticated desktop transport', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  const previous = process.env.ELEVENEX_CODE_ACCESS;
  beforeEach(async () => {
    process.env.ELEVENEX_CODE_ACCESS = 'e'.repeat(64);
    h = await setup();
  });
  afterEach(async () => {
    await h?.close();
    if (previous === undefined) delete process.env.ELEVENEX_CODE_ACCESS;
    else process.env.ELEVENEX_CODE_ACCESS = previous;
  });

  it('admits a new request after 128 retired receipts and keeps an unresolved primary fenced', async () => {
    const { leadId, primaryId } = h;
    const old = h.db
      .insert(leadMessages)
      .values(
        Array.from({ length: 128 }, (_, i) => ({
          leadId,
          requestId: 'old-' + i,
          side: false,
          author: 'user' as const,
          text: 'Older request',
          delivery: 'unconfirmed' as const,
        })),
      )
      .returning({ id: leadMessages.id })
      .all();
    h.db
      .insert(leadParallelRequests)
      .values(
        old.map(({ id }) => ({
          leadId,
          messageId: id,
          rootId: id,
          hostSessionId: primaryId,
          state: 'unconfirmed' as const,
        })),
      )
      .run();
    expect((await h.page()).pendingCount).toBe(0);
    const fresh = await h.send({ text: 'Fresh request', requestId: 'fresh' });
    const run = await h.run(0);
    expect(run.id).toBe(primaryId);
    run.finish('Fresh answer');
    expect((await h.page()).messages.at(-1)?.response?.sourceMessageId).toBe(
      fresh.id,
    );
    h.db
      .insert(leadMessages)
      .values({
        leadId,
        side: false,
        author: 'user',
        text: 'Unresolved primary',
        requestId: 'lost',
        delivery: 'unconfirmed',
        hostSessionId: primaryId,
        promptId: 'claim:lost',
      })
      .run();
    // A client using the original serial path cannot bypass the primary.
    const next = await h.send({ text: 'Next', requestId: 'next' }, false);
    expect(next.delivery).toBe('queued');
    expect((await h.page()).pendingCount).toBe(2);
    expect(h.calls).toHaveLength(1);
  });

  it('accepts ordinary main requests concurrently and links each result even if the primary finishes last', async () => {
    const a = await h.send({ text: 'Original request', requestId: 'a' });
    const first = await h.run(0);
    const independent = { text: 'Independent check', requestId: 'b' };
    const [b, retry, c, d] = await Promise.all([
      h.send(independent),
      h.send(independent),
      h.send({ text: 'Inspect docs', requestId: 'c' }),
      h.send({ text: 'Inspect tests', requestId: 'd' }),
    ]);
    await h.run(3);
    expect(b.id).toBe(retry.id);
    expect(first.id).toBe(h.primaryId);
    expect(h.calls).toHaveLength(4);
    expect(h.active.size).toBe(4);
    expect(h.db.select().from(workspaces).all()).toHaveLength(1);
    const busy = await h.page();
    expect(busy.pendingCount).toBe(4);
    const reverse = [b, c, d].sort((left, right) => right.id - left.id);
    for (const source of reverse) {
      const row = busy.messages.find((item) => item.id === source.id);
      expect(row?.progress?.phase).toBe('active');
      expect(row?.progress?.sessionId).toBeUndefined();
      expect(row?.response?.sourceMessageId).toBe(source.id);
      const run = h.calls.find((call) => call.prompt.endsWith(source.text))!;
      expect(run.id).not.toBe(h.primaryId);
      expect(run.prompt).not.toContain(h.side.text);
      const settled = once(h.lifecycle, 'lead-parallel-settled', {
        signal: AbortSignal.timeout(3000),
      });
      run.finish('Answer to ' + source.text);
      await settled;
      expect(h.active.has(first.id)).toBe(true);
    }
    const before = await h.page();
    expect(before.messages.find((row) => row.id === a.id)?.delivery).toBe(
      'accepted',
    );
    expect((await h.send(independent)).id).toBe(b.id);
    first.finish('Answer to ' + a.text);
    const main = await h.page();
    const results = main.messages.filter((row) => row.author === 'lead');
    expect(results.map((row) => row.response?.sourceMessageId)).toEqual(
      [...reverse, a].map((row) => row.id),
    );
    for (const source of [a, b, c, d]) {
      const result = results.find(
        (row) => row.response?.sourceMessageId === source.id,
      )!;
      expect(result.rootId).toBeNull();
      expect(result.text).toBe('Answer to ' + source.text);
      expect(
        main.messages.find((row) => row.id === source.id)?.response
          ?.resultMessageId,
      ).toBe(result.id);
      const cropped = readLeadMessagePage(
        (
          await h.request('leadMessages', {
            leadId: h.leadId,
            before: result.id + 1,
            limit: 1,
          })
        ).value,
      );
      expect(cropped.messages[0].response?.sourceMessageId).toBe(source.id);
    }
    expect(main.pendingCount).toBe(0);
    expect(h.calls).toHaveLength(4);
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
    await h.send(
      { text: 'Summarize the three checks', requestId: 'follow-main' },
      false,
    );
    const follow = await h.run(4);
    expect(follow.id).toBe(h.primaryId);
    for (const source of [b, c, d])
      expect(follow.prompt).toContain('Answer to ' + source.text);
    expect(follow.prompt).not.toContain(h.side.text);
    follow.finish('Summarized');
    await h.send(
      { rootId: b.id, text: 'Which files?', requestId: 'follow-b' },
      false,
    );
    const scoped = await h.run(5);
    expect(scoped.prompt).toContain('Answer to ' + b.text);
    expect(scoped.prompt).not.toContain('Answer to ' + c.text);
    expect(scoped.prompt).not.toContain('Answer to ' + d.text);
    scoped.finish('Those files');
    expect((await h.page(b.id)).messages.at(-1)?.text).toBe('Those files');
  });

  it('admits a burst without a scheduling choice and starts saved messages as capacity returns', async () => {
    h.db
      .update(orchestrators)
      .set({ taskLimit: 2 })
      .where(eq(orchestrators.id, h.leadId))
      .run();
    await h.send({ text: 'Keep working', requestId: 'original' });
    const primary = await h.run(0);
    const burst = await Promise.all(
      Array.from({ length: 7 }, (_, index) =>
        h.send({
          text: 'Independent check ' + index,
          requestId: 'check-' + index,
        }),
      ),
    );
    await h.run(2);
    const busy = await h.page();
    expect(h.calls).toHaveLength(3);
    expect(h.active.size).toBe(3);
    expect(busy.pendingCount).toBe(8);
    expect(
      busy.messages.filter((row) => row.progress?.phase === 'waiting'),
    ).toHaveLength(5);
    const order = burst.sort((left, right) => left.id - right.id);
    for (const [index, source] of order.entries()) {
      const current = await h.run(index + 1);
      expect(current.prompt.endsWith(source.text)).toBe(true);
      expect(h.active.size).toBeLessThanOrEqual(3);
      const settled = once(h.lifecycle, 'lead-parallel-settled', {
        signal: AbortSignal.timeout(3000),
      });
      current.finish('Verified ' + index);
      await settled;
    }
    expect(h.active).toEqual(new Set([primary.id]));
    primary.finish('Done');
    const main = await h.page();
    expect(main.pendingCount).toBe(0);
    expect(main.messages.filter((row) => row.author === 'lead')).toHaveLength(
      8,
    );
    expect(h.calls).toHaveLength(8);
    expect(h.runtime.getHistory).not.toHaveBeenCalled();
  });

  it('keeps simultaneous approvals in their own conversations and rejects a withdrawn action', async () => {
    await h.send({ text: 'Primary', requestId: 'a' });
    await h.run(0);
    await h.send({ text: 'Public plan', requestId: 'b' });
    const mainRun = await h.run(1);
    await h.send({ text: 'Thread plan', requestId: 'c', rootId: h.root.id });
    const threadRun = await h.run(2);
    const propose = (sessionId: number, title: string) =>
      h.plan.startParallel(sessionId, {
        title,
        brief: title,
        doneWhen: 'Verified',
        reportSpec: 'Results',
        scope: [title],
      }).decisionId!;
    const mainId = propose(mainRun.id, 'Main');
    const threadId = propose(threadRun.id, 'Thread');
    expect(mainId).not.toBe(threadId);
    expect(
      (await h.page()).messages.flatMap(
        (row) => row.cards?.leadDecisionIds ?? [],
      ),
    ).toEqual([mainId]);
    expect(
      (await h.page(h.root.id)).messages.flatMap(
        (row) => row.cards?.leadDecisionIds ?? [],
      ),
    ).toEqual([threadId]);
    const approval = {
      decisionId: mainId,
      expectedVersion: h.decisions.get(mainId).version,
      choice: 'start',
      note: '',
      requestId: 'approval',
      delegated: false,
      remember: false,
    };
    expect(
      (await h.request('decisionsAnswer', approval, true, false)).status,
    ).toBe(403);
    h.decisions.withdraw(h.leadId, mainId, 'Plan changed');
    const stale = await h.request('decisionsAnswer', approval);
    expect(stale.value).toMatchObject({
      status: 'conflict',
      decision: { id: mainId, state: 'withdrawn' },
    });
    expect(h.decisions.get(threadId).state).toBe('open');
    expect(h.board.entries(h.leadId).every((entry) => !entry.taskId)).toBe(
      true,
    );
    expect(h.calls).toHaveLength(3);
  });

  it('keeps a late public result in the next serialized reply without including later user messages', async () => {
    await h.send({ text: 'Original request', requestId: 'original' });
    const primary = await h.run(0);
    const rootId = h.root.id;
    await h.send({ text: 'Look up item 27', requestId: 'find', rootId });
    const other = await h.run(1);
    const pending = await h.send(
      { text: 'Explain it', requestId: 'explain', rootId },
      false,
    );
    await h.send(
      { text: 'This is a later instruction', requestId: 'later', rootId },
      false,
    );
    primary.finish('Main result');
    const settled = once(h.lifecycle, 'lead-parallel-settled', {
      signal: AbortSignal.timeout(3000),
    });
    other.finish('The number is 27');
    await settled;
    const next = await h.run(2);
    expect(next.id).toBe(h.primaryId);
    expect(next.prompt).toContain('The number is 27');
    expect(next.prompt).not.toContain('This is a later instruction');
    expect(next.prompt).not.toContain(h.side.text);
    next.finish('Explained');
    const thread = await h.page(rootId);
    expect(
      thread.messages.find((row) => row.text === 'Explained')?.response
        ?.sourceMessageId,
    ).toBe(pending.id);
    (await h.run(3)).finish('Later');
  });

  it('keeps follow-ups ordered without exposing foreign roots or private messages', async () => {
    const { leadId } = h;
    const invalid = {
      leadId,
      requestId: 'bad',
      text: 'Reject me',
      side: false,
    };
    expect(
      (await h.request('leadSendMessage', invalid, true, false)).status,
    ).toBe(403);
    for (const rootId of [h.foreign.id, h.side.id]) {
      expect(
        (await h.request('leadSendMessage', { ...invalid, rootId })).status,
      ).toBe(409);
    }
    expect(
      (await h.request('leadSendMessage', { ...invalid, side: 'no' })).status,
    ).toBe(400);
    expect(h.calls).toHaveLength(0);
    await h.send({ text: 'Main', requestId: 'a' });
    const first = await h.run(0);
    const b = await h.send({
      text: 'Investigate',
      requestId: 'b',
      rootId: h.root.id,
    });
    const second = await h.run(1);
    const follow = await h.send({
      text: 'Follow up',
      requestId: 'follow',
      rootId: h.root.id,
    });
    expect(follow.response?.sourceMessageId).toBe(follow.id);
    expect(follow.progress?.phase).toBe('waiting');
    expect(follow.progress?.reason).toContain('previous reply');
    expect(h.calls).toHaveLength(2);
    expect(
      (
        await h.request('leadSendMessage', {
          ...invalid,
          requestId: 'b',
          rootId: h.root.id,
        })
      ).status,
    ).toBe(409);
    second.finish('Answer to first thread request');
    const third = await h.run(2);
    expect(third.prompt).toContain('Answer to first thread request');
    expect(third.prompt).not.toContain(h.side.text);
    const settled = once(h.lifecycle, 'lead-parallel-settled', {
      signal: AbortSignal.timeout(3000),
    });
    third.finish('Answer to follow-up');
    await settled;
    const thread = await h.page(h.root.id);
    const answers = thread.messages.filter((row) => row.author === 'lead');
    expect(answers.map((row) => row.response?.sourceMessageId)).toEqual([
      b.id,
      follow.id,
    ]);
    expect(
      thread.messages.find((row) => row.id === b.id)?.response?.resultMessageId,
    ).toBe(answers[0].id);
    expect(
      thread.messages.find((row) => row.id === follow.id)?.response
        ?.resultMessageId,
    ).toBe(answers[1].id);
    expect(thread.root?.lastReplyId).toBe(answers[1].id);
    const original = readLeadMessagePage(
      (
        await h.request('leadMessages', {
          leadId,
          rootId: h.root.id,
          view: 'main',
          before: answers[0].id + 1,
          limit: 1,
        })
      ).value,
    );
    expect(original.messages.map((row) => row.text)).toEqual([
      'Answer to first thread request',
    ]);
    expect(h.active.has(h.primaryId)).toBe(true);
    const legacy = await h.send(
      { text: 'Old desktop', requestId: 'old', rootId: h.root.id },
      false,
    );
    expect(legacy.delivery).toBe('queued');
    expect(legacy.response).toBeUndefined();
    first.finish('Main result');
    (await h.run(3)).finish('Legacy result');
    expect(h.calls).toHaveLength(4);
  });
});
