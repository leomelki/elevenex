import { EventEmitter } from 'node:events';
import { eq } from 'drizzle-orm';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AgentPromptOptions } from '../../agent-runtime/agent-runtime.types.js';
import type { AgentRuntimeRegistryService } from '../../agent-runtime/agent-runtime-registry.service.js';
import { SessionCompletionNoticesService } from '../../agent-runtime/session-completion-notices.service.js';
import * as schema from '../../database/schema/index.js';
import { NavigationEventsService } from '../../navigation/navigation-events.service.js';
import { OrchestratorActivity } from '../../orchestrators/activity.service.js';
import { OrchestratorAgentActions } from '../../orchestrators/agent-actions.service.js';
import { OrchestratorBoard } from '../../orchestrators/board.service.js';
import { OrchestratorDecisions } from '../../orchestrators/decisions.service.js';
import { OrchestratorHealth } from '../../orchestrators/health.service.js';
import { OrchestratorOwnership } from '../../orchestrators/ownership.service.js';
import { workerAssignment } from '../../orchestrators/worker-assignment.js';
import { SessionCompletionOutbox } from '../../sessions/session-completion-outbox.js';
import type { SessionsService } from '../../sessions/sessions.service.js';
import type { TaskGitService } from '../../tasks/task-git.service.js';
import { setupLeadBoard } from '../../test-setup/lead-board-fixture.js';
import { McpConnectionRegistryService } from '../connection/mcp-connection-registry.service.js';
import { DeepLinkBuilder } from '../deep-link/deep-link.builder.js';
import { AgentHumanChannelService } from '../human-channel/human-channel.js';
import type { McpAgentTokenService } from '../identity/mcp-agent-token.service.js';
import { DeltaCursorStore } from '../tool-registry/delta-cursor.store.js';
import type { McpToolServices } from '../tool-registry/mcp-tool-services.js';
import { ToolRegistryService } from '../tool-registry/tool-registry.service.js';

/** Drive the real delegation, activity and outbox services with a deterministic
 * provider. There is deliberately no model loop or scheduler driving tool calls. */
it.each([
  ['completed', 'Checkout passed.'],
  ['completed', 'blocked: Need a staging account.'],
  ['asked', 'Access the test site?'],
  ['failed', 'Checkout failed.'],
] as const)(
  'waits silently and delivers one %s wake for "%s" despite duplicate events',
  async (kind, summary) => {
    jest.useFakeTimers();
    const { db, sqlite, lead, task, entry, workerId } = setupLeadBoard();
    const host = lead.sessionId!;
    db.update(schema.leadMessages).set({ delivery: 'completed' }).run();
    const navigation = new NavigationEventsService();
    const board = new OrchestratorBoard(db);
    const outbox = new SessionCompletionOutbox(db);
    const sessions = Object.assign(new EventEmitter(), {
      delegationHandoffs: {
        outbox,
        prompts: { recover() {} },
        waiting: () => false,
        cancellingSession: () => false,
      },
      findOne: (id: number) =>
        Promise.resolve(
          db
            .select()
            .from(schema.sessions)
            .where(eq(schema.sessions.id, id))
            .get(),
        ),
      assertSessionWorkspaceLinked: () => Promise.resolve(),
    }) as unknown as SessionsService;
    const idle = { sessionState: 'idle', runPhase: 'idle' };
    let worker: Record<string, unknown> = idle;
    const runtime = Object.assign(new EventEmitter(), {
      info: { id: 'codex', capabilities: { nonInterruptingSteering: true } },
      getHistory: jest.fn(() => Promise.resolve([])),
      getRuntimeState: (id: number) =>
        Promise.resolve({
          sessionId: id,
          ...(id === workerId ? worker : idle),
        }),
      submitPrompt: jest.fn(
        (
          id: number,
          _text: string,
          _title?: string,
          _images?: unknown,
          options?: AgentPromptOptions,
        ) => {
          options?.beforeDispatch?.('running');
          if (id === workerId)
            worker = { sessionState: 'running', runPhase: 'running' };
          options?.onAccepted?.('running');
          return Promise.resolve();
        },
      ),
    });
    const registry = {
      listProviders: () => [runtime.info],
      getProvider: () => runtime,
    } as unknown as AgentRuntimeRegistryService;
    const ownership = new OrchestratorOwnership(board, navigation);
    const agents = new OrchestratorAgentActions(
      board,
      ownership,
      sessions,
      registry,
    );
    const decisions = new OrchestratorDecisions(board, navigation);
    const health = new OrchestratorHealth(board, decisions, agents, navigation);
    const git = {
      resolve: () => Promise.resolve('head'),
    } as unknown as TaskGitService;
    const activity = new OrchestratorActivity(
      board,
      registry,
      sessions,
      agents,
      decisions,
      navigation,
      git,
      health,
    );
    const delivery = new SessionCompletionNoticesService(registry, sessions);
    const readBoard = jest.fn();
    const buildModel = jest.fn();
    const services = {
      sessions,
      agentRuntime: registry,
      conversationExport: { buildModel },
      orchestrators: {
        board,
        ownership,
        agents,
        activity,
        readBoard,
        callerRole: () => 'lead',
      },
    } as unknown as McpToolServices;
    const tools = new ToolRegistryService(
      services,
      new DeltaCursorStore(),
      new DeepLinkBuilder(),
      new AgentHumanChannelService(),
      {
        resolveSessionId: () => Promise.resolve(host),
      } as unknown as McpAgentTokenService,
      new McpConnectionRegistryService(),
      navigation,
    );
    const calls: string[] = [];
    const handles = new Map<
      string,
      (input: object) => Promise<CallToolResult>
    >();
    const server = {
      registerTool(
        name: string,
        _config: unknown,
        handler: (args: object, extra: object) => Promise<CallToolResult>,
      ) {
        handles.set(name, (args) => {
          calls.push(name);
          return handler(args, {
            signal: new AbortController().signal,
            authInfo: { token: 'fixture' },
          });
        });
      },
    };
    const emit = () =>
      runtime.emit('event', {
        type: 'run_state',
        payload: { sessionId: workerId, ...worker },
      });
    try {
      activity.onApplicationBootstrap();
      delivery.onApplicationBootstrap();
      tools.registerAll(server as never, undefined, 'lead');
      expect(handles.has('await_session_event')).toBe(false);
      const sent = await handles.get('message_agent')!({
        entryKey: entry.entryKey,
        ownershipVersion: 3,
        sessionId: workerId,
        text: 'Verify checkout',
        requestId: 'assignment',
        continuity: {
          assignmentId: workerAssignment(
            db,
            lead.id,
            board.entries(lead.id)[0],
            3,
            workerId,
          ).assignmentId,
          reason: 'Finish the existing checkout verification.',
        },
      });
      expect(sent.isError).toBeFalsy();
      expect(sent.structuredContent?.nextStep).toContain('end this turn');
      const longCommand = summary.startsWith('blocked:');
      if (longCommand)
        worker.currentTool = { command: 'Check the staging account' };
      emit();
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      expect(runtime.submitPrompt.mock.calls.map((call) => call[0])).toEqual([
        workerId,
      ]);
      expect(calls).toEqual(['message_agent']);
      expect(
        db.select().from(schema.sessionCompletionNotices).all(),
      ).toMatchObject([
        { kind: longCommand ? 'long_command' : 'quiet', state: 'consumed' },
      ]);
      if (kind === 'completed') {
        activity.enrich(workerId, summary);
        db.update(schema.sessions)
          .set({ lastCompletionAt: new Date().toISOString() })
          .where(eq(schema.sessions.id, workerId))
          .run();
        worker = idle;
      } else if (kind === 'asked') {
        worker = {
          runPhase: 'waiting',
          sessionState: 'requires_action',
          pendingPermissionRequest: { requestId: 'confirm', title: summary },
        };
      } else {
        worker = {
          runPhase: 'error',
          sessionState: 'idle',
          lastError: summary,
        };
      }
      emit();
      emit();
      await jest.advanceTimersByTimeAsync(5000);
      emit();
      sessions.emit('session-handoff-changed', { sessionId: host });
      await jest.advanceTimersByTimeAsync(5000);
      expect(runtime.submitPrompt.mock.calls.map((call) => call[0])).toEqual([
        workerId,
        host,
      ]);
      const wake = runtime.submitPrompt.mock.calls[1][1];
      const event = db
        .select()
        .from(schema.sessionCompletionNotices)
        .where(eq(schema.sessionCompletionNotices.kind, kind))
        .get()!;
      expect(event.state).toBe('accepted');
      expect(wake).toContain('[Elevenex lead update ' + event.wakeId + ']');
      expect(wake).toContain('read_report(eventId=' + event.id + ')');
      expect(wake).toContain('entryKey=' + entry.entryKey);
      expect(wake).toContain('taskId=' + task.id);
      expect(wake).toContain('sessionId=' + workerId);
      expect(wake).toContain('ownershipVersion=3');
      expect(wake).toContain(summary);
      if (kind === 'asked')
        expect(wake).toContain(
          'pendingActionKey="session:' + workerId + ':confirm"',
        );
      expect(wake).not.toMatch(/lead_board|read_session|await_session_event/);
      expect(calls).toEqual(['message_agent']);
      expect(readBoard).not.toHaveBeenCalled();
      expect(buildModel).not.toHaveBeenCalled();
      expect(runtime.getHistory).not.toHaveBeenCalled();
    } finally {
      delivery.onModuleDestroy();
      activity.onModuleDestroy();
      health.onModuleDestroy();
      navigation.onModuleDestroy();
      sqlite.close();
      jest.useRealTimers();
    }
  },
);
