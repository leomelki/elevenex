import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AgentPromptOptions } from '../../agent-runtime/agent-runtime.types.js';
import type { AgentRuntimeRegistryService } from '../../agent-runtime/agent-runtime-registry.service.js';
import { orchestratorMessages, sessions } from '../../database/schema/index.js';
import { NavigationEventsService } from '../../navigation/navigation-events.service.js';
import { OrchestratorAgentActions } from '../../orchestrators/agent-actions.service.js';
import { boardFollowUps } from '../../orchestrators/board-updates.js';
import { OrchestratorBoard } from '../../orchestrators/board.service.js';
import { OrchestratorOwnership } from '../../orchestrators/ownership.service.js';
import {
  workerAssignment,
  recordWorkerAssignment,
} from '../../orchestrators/worker-assignment.js';
import { latestLeadTurn } from '../../orchestrators/chat-records.js';
import {
  orchestratorTurns,
  orchestratorPlanEntries,
  sessionCompletionNotices,
} from '../../database/schema/index.js';
import type { SessionsService } from '../../sessions/sessions.service.js';
import { setupLeadBoard } from '../../test-setup/lead-board-fixture.js';
import { orchestratorCatalog } from '../tool-registry/orchestrator-authority.js';
import type { ToolContext } from '../tool-registry/tool.types.js';

function setup() {
  const {
    db,
    sqlite,
    lead,
    task,
    entry,
    workerId,
    session,
    notice,
    messageId,
  } = setupLeadBoard();
  const nav = new NavigationEventsService();
  const board = new OrchestratorBoard(db);
  const ownership = new OrchestratorOwnership(board, nav);
  const delivered: string[] = [];
  let busy = true;
  let disconnect = false;
  const runtime = {
    getRuntimeState: jest.fn(() =>
      Promise.resolve({ runPhase: busy ? 'running' : 'idle' }),
    ),
    submitPrompt: (
      _id: number,
      text: string,
      _title: unknown,
      _images: unknown,
      options: AgentPromptOptions,
    ) => {
      options.beforeDispatch?.();
      delivered.push(text);
      if (disconnect) throw new Error('Disconnected');
      options.onAccepted?.('running');
      return Promise.resolve();
    },
  };
  const agents = new OrchestratorAgentActions(
    board,
    ownership,
    {
      findOne: (id: number) =>
        Promise.resolve(
          db.select().from(sessions).where(eq(sessions.id, id)).get(),
        ),
    } as unknown as SessionsService,
    { getProvider: () => runtime } as unknown as AgentRuntimeRegistryService,
  );
  const ctx = {
    agentSessionId: lead.sessionId,
    services: { orchestrators: { board, ownership, agents } },
  } as unknown as ToolContext;
  const tool = orchestratorCatalog('lead').find(
    (t) => t.name === 'message_agent',
  )!;
  const assignment = (id: number) =>
    workerAssignment(
      db,
      lead.id,
      board.entries(lead.id)[0],
      3,
      id,
      latestLeadTurn(db, lead.sessionId!)?.id,
    );
  const send = async (
    requestId: string,
    text: string,
    replacePendingId?: number,
    sessionId = workerId,
    proof: string | null = assignment(sessionId).assignmentId,
  ) => {
    const args = z.object(tool.inputShape).parse({
      entryKey: entry.entryKey,
      ownershipVersion: 3,
      requestId,
      text,
      replacePendingId,
      sessionId,
      ...(proof && {
        continuity: {
          assignmentId: proof,
          reason: 'Recheck the checkout path you verified previously.',
        },
      }),
    });
    return (await tool.handler(args, ctx)).data;
  };
  return {
    workerId,
    send,
    delivered,
    runtime,
    db,
    lead,
    entry,
    assignment,
    notice,
    messageId,
    sibling: () => session(task.id),
    idle: () => {
      busy = false;
    },
    disconnect: () => {
      disconnect = true;
    },
    deliver: () => agents.deliver(workerId),
    followUps: () => boardFollowUps(db, lead.id, [task.id]).followUps,
    desktop: () =>
      agents.message({
        taskId: task.id,
        expectedOwnershipVersion: 3,
        requestId: 'human',
        text: 'Keep this instruction',
      }),
    states: () =>
      db
        .select({ state: orchestratorMessages.state })
        .from(orchestratorMessages)
        .orderBy(orchestratorMessages.id)
        .all()
        .map((row) => row.state),
    close: () => {
      nav.onModuleDestroy();
      sqlite.close();
    },
  };
}

describe('Lead follow-up receipts', () => {
  let f: ReturnType<typeof setup>;
  beforeEach(() => {
    f = setup();
  });
  afterEach(() => f.close());
  it('requires deliberate continuity for a fresh human request on either idle worker', async () => {
    const { db, lead, entry, workerId, messageId } = f;
    db.insert(orchestratorTurns)
      .values({
        sessionId: lead.sessionId!,
        promptId: 'human',
        cards: {},
        delivery: { leadId: lead.id, messageId },
      })
      .run();
    const sibling = f.sibling();
    recordWorkerAssignment(db, lead.id, entry.id, 3, sibling, {
      title: 'Check filters',
      brief: 'Verify date range filters',
      readOnly: true,
    });
    db.update(sessions)
      .set({ lastCompletionAt: new Date().toISOString() })
      .where(eq(sessions.workspaceId, entry.taskId!))
      .run();
    f.idle();
    for (const id of [workerId, sibling])
      await expect(
        f.send(
          'new-' + id,
          'Investigate duplicate invoices',
          undefined,
          id,
          null,
        ),
      ).rejects.toThrow('continuity');
    const previous = f.assignment(sibling);
    expect(previous.assignment).toMatchObject({
      brief: 'Verify date range filters',
      readOnly: true,
    });
    await expect(
      f.send(
        'wrong',
        'Wrong target',
        undefined,
        workerId,
        previous.assignmentId,
      ),
    ).rejects.toThrow('continuity');
    expect(f.runtime.getRuntimeState).not.toHaveBeenCalled();
    expect(f.states()).toEqual([]);
    await f.send(
      'legit',
      'Recheck the date range filters',
      undefined,
      sibling,
      previous.assignmentId,
    );
    expect(f.delivered).toHaveLength(1);
    db.insert(orchestratorTurns)
      .values({
        sessionId: lead.sessionId!,
        promptId: 'next',
        cards: {},
        delivery: { leadId: lead.id, messageId: messageId + 1 },
      })
      .run();
    await expect(
      f.send('stale', 'Recheck', undefined, sibling, previous.assignmentId),
    ).rejects.toThrow('continuity');
  });
  it('checks a queued assignment again before starting an idle worker', async () => {
    await f.send('queued', 'Verify checkout');
    f.db.update(orchestratorPlanEntries).set({ brief: 'Other work' }).run();
    f.idle();
    await expect(f.deliver()).rejects.toThrow('assignment changed');
    expect(f.delivered).toHaveLength(0);
    expect(f.states()).toEqual(['pending']);
  });
  it('lets a bound worker wake continue directly, without authorizing its sibling', async () => {
    f.notice('complete');
    f.db
      .update(sessionCompletionNotices)
      .set({ wakeId: 'wake', state: 'accepted' })
      .run();
    f.db
      .insert(orchestratorTurns)
      .values({
        sessionId: f.lead.sessionId!,
        promptId: 'wake',
        cards: {},
        delivery: { leadId: f.lead.id, wakeId: 'wake' },
      })
      .run();
    await expect(
      f.send('reply', 'Correct the failed check', undefined, f.workerId, null),
    ).resolves.toMatchObject({ delivery: 'pending' });
    await expect(
      f.send('other', 'Correct the failed check', undefined, f.sibling(), null),
    ).rejects.toThrow('continuity');
  });
  it('replaces only the specified pending instruction and preserves other work and retry receipts', async () => {
    const old = 'Add a Requests menu';
    const next = 'Use one Send, no menu';
    expect(await f.send('old', old)).toMatchObject({
      messageId: 1,
      sessionId: f.workerId,
      delivery: 'pending',
    });
    expect(await f.send('old', old)).toMatchObject({
      repeated: true,
      messageId: 1,
      delivery: 'pending',
    });
    expect(f.runtime.getRuntimeState).toHaveBeenCalledTimes(1);
    await expect(f.send('old', next)).rejects.toThrow('already used');
    await expect(f.send('duplicate', old)).rejects.toThrow('Identical');
    await expect(f.send('foreign', next, 1, f.sibling())).rejects.toThrow(
      'unsent',
    );
    await f.send('keep', 'Check mobile');
    expect(await f.send('new', next, 1)).toMatchObject({
      messageId: 3,
      delivery: 'pending',
    });
    expect(await f.send('old', old)).toMatchObject({ delivery: 'dropped' });
    expect(f.followUps()).toMatchObject(
      ['new', 'keep'].map((requestId, i) => ({
        messageId: 3 - i,
        sessionId: f.workerId,
        requestId,
        delivery: 'pending',
      })),
    );
    f.idle();
    await f.deliver();
    await f.deliver();
    expect(await f.send('new', next, 1)).toMatchObject({
      delivery: 'sent',
      repeated: true,
    });
    await expect(f.send('late', 'Too late', 3)).rejects.toThrow('unsent');
    expect(f.states()).toEqual(['dropped', 'sent', 'sent']);
    expect(f.delivered).toEqual([
      expect.stringContaining('Check mobile'),
      expect.stringContaining(next),
    ]);
    expect(f.followUps()).toEqual([]);
  });
  it('wins a race before the dispatch fence without submitting the obsolete instruction', async () => {
    f.idle();
    const old = f.send('old', 'Stale');
    const next = f.send('new', 'Current', 1);
    expect(await old).toMatchObject({ delivery: 'dropped' });
    expect(await next).toMatchObject({ delivery: 'sent' });
    expect(f.delivered).toEqual([expect.stringContaining('Current')]);
  });
  it('does not replace or replay an ambiguous send even on retry', async () => {
    f.idle();
    f.disconnect();
    await expect(f.send('send', 'Check')).rejects.toThrow('Disconnected');
    expect(await f.send('send', 'Check')).toMatchObject({
      delivery: 'unconfirmed',
    });
    await expect(f.send('new', 'Changed', 1)).rejects.toThrow('unsent');
    await expect(f.send('again', 'Check')).rejects.toThrow('unconfirmed');
    await f.deliver();
    expect(f.delivered).toHaveLength(1);
  });
  it('preserves desktop receipts and never replaces an instruction without Lead provenance', async () => {
    expect(await f.desktop()).toEqual({ accepted: true });
    await expect(f.send('new', 'Ignore it', 1)).rejects.toThrow('unsent');
    expect(f.states()).toEqual(['pending']);
    expect(f.followUps()?.[0].requestId).toBeNull();
  });
});
