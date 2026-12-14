import type { OrchestratorCheckout } from '../orchestrators/checkout.service.js';
import { parallelToolNames } from '../orchestrators/parallel-tools.js';
import { readFile } from 'node:fs/promises';
import { SESSION_TOOL_INSTRUCTIONS } from '../mcp/session-tool-context.js';
import * as artefactTarget from '../task-artefacts/task-artefact-target.js';
import { jest } from '@jest/globals';

jest.mock('../session-title/session-title.service.js', () => ({
  SessionTitleService: class SessionTitleService {},
}));
// This unit suite supplies a session fake; loading its native PTY graph is unnecessary.
jest.mock('../sessions/sessions.service.js', () => ({
  SessionsService: class SessionsService {},
}));

import { CodexRuntimeService } from './codex-runtime.service.js';
import { CodexAppServerClient, CodexAppServerResponseError } from './codex-app-server.js';
import type { CodexAppServerNotification } from './codex-app-server.js';
import { chatWork } from '../desktop-workspace/desktop-chat-work.js';
import type { TurnChangesService } from '../agent-runtime/turn-changes.service.js';
import { sessionAgentPrompt, splitSessionAgentPrompt } from '../sessions/session-agent-message.js';

describe('CodexRuntimeService', () => {
  const terminalList = 'thread/backgroundTerminals/list';
  const terminalClean = 'thread/backgroundTerminals/clean';
  const commandItem = {
    type: 'commandExecution',
    id: 'command-1',
    source: 'unifiedExecStartup',
    processId: '12345',
  };
  const terminal = { processId: '12345', command: 'sleep 12' };

  it('publishes Codex background commands separately from an idle turn, then clears them on exit', async () => {
    const { service, sessionsService, appServer, hooksService } = createService();
    sessionsService.findOne.mockResolvedValue({ ...session, codexSessionId: 'root' });
    let listed = [terminal];
    appServer.request.mockImplementation(async method =>
      method === terminalList ? { data: listed } : { data: [] },
    );
    const events = jest.fn();
    service.on('event', events);
    service.onModuleInit();
    try {
      await service.getRuntimeState(7);
      const receive = appServer.onNotification.mock.calls[0][0];
      const notify = (method: string, threadId = 'root') =>
        receive({ method, params: { threadId, item: commandItem } });

      notify('item/started', 'other');
      notify('turn/completed', 'other');
      notify('item/started');
      expect(appServer.request.mock.calls.map(([method]) => method)).not.toContain(terminalList);
      expect((await service.getRuntimeState(7)).backgroundWork).toEqual([]);

      notify('turn/completed');
      await new Promise(setImmediate);
      const backgroundWork = [
        expect.objectContaining({ id: 'task:root:12345', kind: 'task', label: 'sleep 12' }),
      ];
      expect(await service.getRuntimeState(7)).toMatchObject({
        runPhase: 'idle', sessionState: 'idle', canInterrupt: false, backgroundWork,
      });
      expect(events).toHaveBeenCalledWith(expect.objectContaining({
        type: 'run_state',
        payload: expect.objectContaining({ sessionId: 7, runPhase: 'idle', backgroundWork }),
      }));
      expect(hooksService.updateRuntimeActivity).toHaveBeenLastCalledWith(
        7, expect.objectContaining({ activityStatus: 'idle', backgroundActive: true }),
        { authoritative: true, provider: 'codex' },
      );
      expect(appServer.addRef).toHaveBeenCalledTimes(1);

      listed = [];
      notify('item/completed');
      await new Promise(setImmediate);
      expect((await service.getRuntimeState(7)).backgroundWork).toEqual([]);
      expect(appServer.release).toHaveBeenCalledTimes(1);
    } finally {
      service.onModuleDestroy();
    }
  });

  it('cleans session-owned Codex terminals and confirms exit before releasing the runtime', async () => {
    const { service, sessionsService, appServer } = createService();
    sessionsService.findOne.mockResolvedValue({ ...session, codexSessionId: 'root' });
    let listed = [terminal];
    let cleanFails = true;
    appServer.request.mockImplementation(async method => {
      if (method === terminalList) return { data: listed };
      if (method === terminalClean) {
        if (cleanFails) throw new Error('Temporary Codex failure');
        listed = [];
      }
      return { data: [] };
    });
    service.onModuleInit();
    try {
      await service.getRuntimeState(7);
      const receive = appServer.onNotification.mock.calls[0][0];
      receive({ method: 'item/started', params: { threadId: 'root', item: commandItem } });
      receive({ method: 'turn/completed', params: { threadId: 'root' } });
      await new Promise(setImmediate);

      await expect(service.cleanupSession(7)).rejects.toThrow('background commands stopped');
      expect(appServer.release).not.toHaveBeenCalled();
      cleanFails = false;
      await service.cleanupSession(7);
      expect(appServer.request.mock.calls.filter(([method]) =>
        method === terminalList || method === terminalClean,
      ).map(([method, params]) => [method, params])).toEqual([
        [terminalList, { threadId: 'root', limit: 64 }],
        [terminalList, { threadId: 'root', limit: 1 }],
        [terminalClean, { threadId: 'root' }],
        [terminalList, { threadId: 'root', limit: 1 }],
        [terminalClean, { threadId: 'root' }],
        [terminalList, { threadId: 'root', limit: 1 }],
      ]);
      expect(appServer.release).toHaveBeenCalledTimes(1);
    } finally {
      service.onModuleDestroy();
    }
  });

  it.each(['empty', 'unsupported', 'poll'])(
    'stops monitoring Codex terminals after a %s result',
    async scenario => {
      const { service, sessionsService, appServer } = createService();
      sessionsService.findOne.mockResolvedValue({ ...session, codexSessionId: 'root' });
      const listed = scenario === 'poll' ? [terminal] : [];
      appServer.request.mockImplementation(async method => {
        if (method !== terminalList) return { data: [] };
        if (scenario === 'unsupported')
          throw new Error('Invalid request: unknown variant `thread/backgroundTerminals/list`');
        return { data: [...listed] };
      });
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      service.onModuleInit();
      try {
        await service.getRuntimeState(7);
        const receive = appServer.onNotification.mock.calls[0][0];
        receive({ method: 'item/started', params: { threadId: 'root', item: commandItem } });
        receive({ method: 'turn/completed', params: { threadId: 'root' } });
        await new Promise(setImmediate);
        expect((await service.getRuntimeState(7)).backgroundWork).toHaveLength(listed.length);
        listed.length = 0;
        await jest.advanceTimersByTimeAsync(15_000);
        expect((await service.getRuntimeState(7)).backgroundWork).toEqual([]);
        expect(appServer.release).toHaveBeenCalledTimes(1);
        expect(appServer.request.mock.calls.filter(([method]) => method === terminalList))
          .toHaveLength(scenario === 'poll' ? 2 : 1);
      } finally {
        service.onModuleDestroy();
        jest.useRealTimers();
      }
    },
  );

  it.each(['thread/closed', 'elevenex:app-server-down'])(
    'rejects a late terminal list after %s',
    async method => {
      const { service, sessionsService, appServer } = createService();
      sessionsService.findOne.mockResolvedValue({ ...session, codexSessionId: 'root' });
      let reply!: (result: unknown) => void;
      appServer.request.mockImplementation(async name =>
        name === terminalList ? new Promise(resolve => { reply = resolve; }) : { data: [] },
      );
      service.onModuleInit();
      try {
        await service.getRuntimeState(7);
        const receive = appServer.onNotification.mock.calls[0][0];
        receive({ method: 'item/started', params: { threadId: 'root', item: commandItem } });
        receive({ method: 'turn/completed', params: { threadId: 'root' } });
        receive({ method, params: { threadId: 'root' } });
        reply({ data: [terminal] });
        await new Promise(setImmediate);
        expect((await service.getRuntimeState(7)).backgroundWork).toEqual([]);
        expect(appServer.release).toHaveBeenCalledTimes(1);
      } finally {
        service.onModuleDestroy();
      }
    },
  );

  it('preserves assistant phases across live deltas and item receipts', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const notify = (method: string, params: Record<string, unknown>) =>
      wire.notificationHandler({ method, params: { threadId: 'thread-1', turnId: 'turn-1', ...params } });
    try {
      const pending = service.submitPrompt(7, 'Run the checks');
      await new Promise<void>(resolve => setImmediate(resolve));
      const progress = { id: 'progress', type: 'agentMessage', phase: 'commentary' };
      notify('item/started', { item: { ...progress, text: '' } });
      notify('item/agentMessage/delta', { itemId: progress.id, delta: 'Checking.' });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect((await service.getRuntimeState(7)).liveItems).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: progress.id, assistantPhase: 'commentary', content: 'Checking.' }),
      ]));

      notify('item/completed', { item: { id: progress.id, type: progress.type, text: 'Still checking.' } });
      notify('item/completed', { item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text: 'Passed.' } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect((await service.getRuntimeState(7)).liveItems).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: progress.id, assistantPhase: 'commentary', content: 'Still checking.' }),
        expect.objectContaining({ id: 'reply', assistantPhase: 'final', content: 'Passed.' }),
      ]));
      notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      await pending;
    } finally {
      service.onModuleDestroy();
    }
  });

  it.each([
    'completed',
    'failed',
    'interrupted',
    'foreign',
    'commentary',
    'unidentified',
  ] as const)(
    'reports an authoritative final only for the matching completed native turn (%s)',
    async (scenario) => {
      const { service, appServer } = createService();
      const wire = wireAppServerTurn(appServer);
      const finals: { promptId: string; text: string }[] = [];
      const notify = (method: string, fields: Record<string, unknown>) =>
        wire.notificationHandler({
          method,
          params: { threadId: 'thread-1', turnId: 'turn-1', ...fields },
        });
      try {
        const run = service.submitPrompt(7, 'Question', undefined, undefined, {
          onTurnFinal: (promptId, text) => finals.push({ promptId, text }),
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        notify('item/completed', {
          item: {
            type: 'userMessage',
            id: 'human',
            content: [{ type: 'text', text: 'Question' }],
          },
        });
        notify('item/completed', {
          turnId:
            scenario === 'foreign'
              ? 'other'
              : scenario === 'unidentified'
                ? undefined
                : 'turn-1',
          item: {
            type: 'agentMessage',
            id: 'answer',
            phase: scenario === 'commentary' ? 'commentary' : 'final_answer',
            text: 'Verified result',
          },
        });
        expect(finals).toEqual([]);
        notify('turn/completed', {
          turn: {
            id: 'turn-1',
            status:
              scenario === 'failed' || scenario === 'interrupted'
                ? scenario
                : 'completed',
          },
        });
        await run;
        expect(finals).toEqual(
          scenario === 'completed'
            ? [{ promptId: 'human', text: 'Verified result' }]
            : [],
        );
      } finally {
        service.onModuleDestroy();
      }
    },
  );

  it('updates a native patch and interleaved commentary at their first live positions', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const notify = (method: string, params: Record<string, unknown>) =>
      wire.notificationHandler({ method, params: { threadId: 'thread-1', turnId: 'turn-1', ...params } });
    try {
      const pending = service.submitPrompt(7, 'Apply a patch');
      await new Promise(setImmediate);
      const patch = { type: 'fileChange', id: 'patch', changes: [], status: 'inProgress' };
      const progress = { type: 'agentMessage', id: 'progress', text: '', phase: 'commentary' };
      notify('item/started', { item: progress });
      notify('item/started', { item: patch });
      notify('item/agentMessage/delta', { itemId: progress.id, delta: 'Editing.' });
      await new Promise(setImmediate);
      const started = (await service.getRuntimeState(7)).liveItems;
      expect(started.map(item => item.id)).toEqual(['progress', 'patch:tool_use']);

      const completed = { ...patch, changes: [{ kind: 'add', path: 'notes.txt', diff: 'Notes' }], status: 'completed' };
      notify('item/completed', { item: completed });
      notify('item/completed', { item: { type: 'agentMessage', id: 'answer', text: 'Done.' } });
      notify('item/agentMessage/delta', { itemId: 'answer', delta: 'Done.' });
      notify('item/completed', { item: completed });
      notify('item/started', { item: patch });
      await new Promise(setImmediate);
      const rows = (await service.getRuntimeState(7)).liveItems;
      expect(rows.map(item => item.id)).toEqual(['progress', 'patch:tool_use', 'patch:tool_result', 'answer']);
      expect(rows[1]).toMatchObject({ timestamp: started[1].timestamp, toolInput: { changes: completed.changes } });
      expect(rows[2]).toMatchObject({ toolUseId: patch.id, isError: false });
      expect(rows[3].content).toBe('Done.');
      notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      await pending;
    } finally {
      service.onModuleDestroy();
    }
  });

  it('updates one plan notice for the owned turn and preserves model reroutes in the timeline', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const notify = (method: string, params: Record<string, unknown>) =>
      wire.notificationHandler({ method, params: { threadId: 'thread-1', turnId: 'turn-1', ...params } });
    try {
      const pending = service.submitPrompt(7, 'Run the checks');
      await new Promise(setImmediate);
      notify('turn/plan/updated', { plan: [{ step: 'Run tests', status: 'inProgress' }] });
      notify('model/rerouted', { fromModel: 'initial-model', toModel: 'fallback-model' });
      notify('model/rerouted', { threadId: 'other', fromModel: 'secret', toModel: 'different' });
      notify('turn/plan/updated', { plan: [{ step: 'Run tests', status: 'completed' }] });
      await new Promise(setImmediate);
      expect((await service.getRuntimeState(7)).liveItems).toMatchObject([
        { id: 'codex-plan:turn-1', kind: 'system', content: 'Plan updated\n\nDone · Run tests' },
        { id: 'codex-reroute:turn-1', kind: 'system', notice: { kind: 'model', tone: 'warning' },
          content: 'Codex switched models\n\ninitial-model → fallback-model' },
      ]);
      notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      await pending;
    } finally {
      service.onModuleDestroy();
    }
  });

  it('forwards only successful patch completions and command boundaries for the owned turn', async () => {
    const capture = { id: 'capture' };
    const changes = {
      begin: jest.fn(async () => capture), finish: jest.fn(async () => undefined),
      recordCodexPatch: jest.fn(), startCodexEdit: jest.fn(), startCommand: jest.fn(), endCommand: jest.fn(),
    };
    const { service, appServer } = createService(undefined, changes);
    const wire = wireAppServerTurn(appServer);
    const notify = (method: string, params: Record<string, unknown>) =>
      wire.notificationHandler({ method, params: { threadId: 'thread-1', turnId: 'turn-1', ...params } });
    try {
      const pending = service.submitPrompt(7, 'Apply a patch then run a command');
      await new Promise(setImmediate);
      const patch = { type: 'fileChange', id: 'patch', changes: [{ kind: { type: 'add' }, path: 'file.txt', diff: 'new\n' }] };
      notify('item/started', { item: { ...patch, status: 'inProgress' } });
      notify('item/completed', { item: { ...patch, id: 'failed', status: 'failed' } });
      notify('item/completed', { item: { ...patch, id: 'declined', status: 'declined' } });
      notify('item/completed', { item: { ...patch, status: 'completed' }, turnId: 'other-turn' });
      notify('item/completed', { item: { ...patch, status: 'completed' }, threadId: 'other-thread' });
      notify('item/completed', { item: { ...patch, status: 'completed' } });
      notify('item/completed', { item: { ...patch, status: 'completed' } });
      const command = { type: 'commandExecution', id: 'command', command: 'run', cwd: '/tmp/project' };
      notify('item/started', { item: { ...command, status: 'inProgress' } });
      notify('item/completed', { item: { ...command, status: 'failed', exitCode: 1 } });
      notify('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
      await pending;
      expect(changes.recordCodexPatch.mock.calls).toEqual([[capture, 'patch', 'turn-1', patch.changes]]);
      expect(changes.startCommand.mock.calls).toEqual([[capture, 'command', 'Command']]);
      expect(changes.startCodexEdit.mock.calls).toEqual([[capture, 'patch', patch.changes]]);
      expect(changes.endCommand.mock.calls).toEqual([
        [capture, 'failed', 'failed'], [capture, 'declined', 'failed'],
        [capture, 'patch', 'completed'], [capture, 'command', 'failed'],
      ]);
      expect(changes.finish).toHaveBeenCalledWith(capture, 'thread-1');
    } finally { service.onModuleDestroy(); }
  });

  it('adds a saved permission denial without resorting native activity by its receipt time', async () => {
    const { service, sessionsService, historyService, interactionRows } = createService();
    sessionsService.findOne.mockResolvedValue({ ...session, codexSessionId: 'thread' });
    const timestamp = (second: number) => `2026-11-22T10:00:0${second}.000Z`;
    const history = [
      { id: 'prompt', kind: 'user', content: 'Edit the notes', timestamp: timestamp(1) },
      { id: 'patch', kind: 'tool_use', timestamp: timestamp(6) },
      { id: 'progress', kind: 'assistant', content: 'Checking the edit.', timestamp: timestamp(3) },
    ];
    historyService.getHistory.mockResolvedValue(history);
    interactionRows.push({ toolUseId: 'permission', toolName: 'Permissions', createdAt: timestamp(2),
      resolvedAt: timestamp(3), requestSnapshot: JSON.stringify({ codexSessionId: 'thread' }) });
    expect((await service.getHistory(7)).map(row => row.id)).toEqual(['prompt', 'permission:tool_use', 'patch', 'progress']);
    expect(history).toHaveLength(3);
  });

  it.each(['completed', 'interrupted', 'failed'])(
    'records an unseen reply only for a successful turn (%s)', async status => {
      const { service, sessionsService, appServer } = createService();
      const wire = wireAppServerTurn(appServer);
      try {
        const pending = service.submitPrompt(7, 'Check completion tracking');
        await new Promise<void>(resolve => setImmediate(resolve));
        wire.notificationHandler({ method: 'turn/completed', params: {
          threadId: 'thread-1', turn: { id: 'turn-1', status, ...(status === 'failed' ? { error: { message: 'Failed turn' } } : {}) },
        } });
        await pending;
        if (status === 'completed') expect(sessionsService.markCompletionUnreviewed).toHaveBeenCalledWith(7, 'completed');
        else expect(sessionsService.markCompletionUnreviewed).not.toHaveBeenCalled();
        expect((await service.getRuntimeState(7)).runPhase).toBe(status === 'failed' ? 'error' : 'idle');
      } finally { service.onModuleDestroy(); }
    },
  );
  it('records completion after final evidence and retains successful output if marker storage fails', async () => {
    let finish!: () => void;
    const finishing = new Promise<void>(resolve => { finish = resolve; });
    const changes = { begin: jest.fn(async () => undefined), finish: jest.fn(async () => { await finishing; return undefined; }) };
    const { service, sessionsService, appServer } = createService(undefined, changes);
    sessionsService.markCompletionUnreviewed.mockRejectedValueOnce(new Error('Temporary database failure'));
    const wire = wireAppServerTurn(appServer);
    try {
      const pending = service.submitPrompt(7, 'Reply successfully');
      await new Promise<void>(resolve => setImmediate(resolve));
      wire.notificationHandler({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(changes.finish).toHaveBeenCalled();
      expect(sessionsService.markCompletionUnreviewed).not.toHaveBeenCalled();
      finish(); await pending;
      expect(sessionsService.markCompletionUnreviewed).toHaveBeenCalledTimes(1);
      expect((await service.getRuntimeState(7)).runPhase).toBe('idle');
    } finally { finish(); service.onModuleDestroy(); }
  });
  it('populates and updates Activity from child events without opening agent history', async () => {
    const { service, sessionsService, appServer, historyService } =
      createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'root',
    });
    let notify: (notification: CodexAppServerNotification) => void = () => {
      throw new Error('Not subscribed');
    };
    appServer.onNotification.mockImplementation((handler) => {
      notify = handler;
      return () => undefined;
    });
    let metadataReady: (value: unknown) => void = () => {
      throw new Error('Metadata not requested');
    };
    appServer.request.mockImplementation(async (method) =>
      method === 'thread/read'
        ? new Promise((resolve) => {
            metadataReady = resolve;
          })
        : { data: [] },
    );
    service.onModuleInit();
    try {
      await service.getRuntimeState(7);
      const activity = () =>
        notify({
          method: 'item/completed',
          params: {
            threadId: 'root',
            item: {
              type: 'subAgentActivity',
              id: 'spawn',
              kind: 'started',
              agentThreadId: 'child',
              agentPath: '/root/reviewer',
              model: 'child-model',
              reasoningEffort: 'high',
            },
          },
        });
      activity();
      activity();
      expect((await service.getRuntimeState(7)).backgroundWork).toEqual([
        expect.objectContaining({ label: 'reviewer' }),
      ]);
      notify({
        method: 'item/completed',
        params: {
          threadId: 'child',
          item: {
            type: 'userMessage',
            id: 'assignment',
            content: [{ type: 'text', text: 'Review the live feed' }],
          },
        },
      });
      metadataReady({
        thread: {
          id: 'child',
          agentNickname: 'James',
          agentRole: 'reviewer',
          model: 'old-model',
        },
      });
      await new Promise(setImmediate);
      const controls = { stopTask: false, stopAgent: true, inspectAgent: true };
      const work = chatWork(await service.getRuntimeState(7), controls);
      expect(work.running).toEqual([
        expect.objectContaining({
          title: 'Review the live feed',
          agentName: 'James',
          role: 'reviewer',
          model: 'child-model',
          detail: 'Review the live feed',
        }),
      ]);
      const published = jest.fn();
      service.on('event', published);
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      try {
        jest.advanceTimersByTime(300);
        notify({
          method: 'item/agentMessage/delta',
          params: { threadId: 'child', itemId: 'step', delta: 'Checking ' },
        });
        notify({
          method: 'item/agentMessage/delta',
          params: { threadId: 'child', itemId: 'step', delta: 'update ' },
        });
        jest.advanceTimersByTime(300);
        notify({
          method: 'item/agentMessage/delta',
          params: { threadId: 'child', itemId: 'step', delta: 'ownership' },
        });
        expect(
          published.mock.calls.filter(
            ([event]) => event.type === 'subagent_lifecycle',
          ),
        ).toHaveLength(2);
        expect(
          published.mock.calls.filter(([event]) => event.type === 'run_state'),
        ).toHaveLength(0);
        expect(
          chatWork(await service.getRuntimeState(7), controls).running[0]
            .detail,
        ).toBe('Checking update ownership');
      } finally {
        jest.useRealTimers();
      }
      // A duplicate discovery with absent metadata must preserve the loaded fields.
      notify({
        method: 'item/completed',
        params: {
          threadId: 'root',
          item: {
            type: 'subAgentActivity',
            id: 'spawn',
            kind: 'started',
            agentThreadId: 'child',
          },
        },
      });
      notify({
        method: 'item/completed',
        params: {
          threadId: 'child',
          item: {
            type: 'agentMessage',
            id: 'step',
            text: 'Checking update ownership',
          },
        },
      });
      expect(
        chatWork(await service.getRuntimeState(7), controls).running[0],
      ).toMatchObject({
        title: 'Review the live feed',
        agentName: 'James',
        role: 'reviewer',
        detail: 'Checking update ownership',
        model: 'child-model',
      });
      notify({
        method: 'thread/settings/updated',
        params: {
          threadId: 'child',
          threadSettings: { model: 'new-model', effort: 'low' },
        },
      });
      expect((await service.getRuntimeState(7)).subagents[0]).toMatchObject({
        model: 'new-model',
        reasoningEffort: 'low',
      });
      notify({
        method: 'turn/completed',
        params: { threadId: 'child', turn: { status: 'completed' } },
      });
      const finished = chatWork(await service.getRuntimeState(7), controls);
      expect(finished.running).toEqual([]);
      expect(finished.recent[0].title).toBe('Review the live feed finished');
      expect(
        appServer.request.mock.calls.filter(
          ([method]) => method === 'thread/read',
        ),
      ).toEqual([
        ['thread/read', { threadId: 'child', includeTurns: false }, 10_000],
      ]);
      expect(historyService.getSubagentSnapshot).not.toHaveBeenCalledWith(
        'child',
        expect.anything(),
      );
      expect(historyService.getSubagentSnapshot).not.toHaveBeenCalledWith(
        'child',
        undefined,
      );
    } finally {
      service.onModuleDestroy();
    }
  });

  it.each(['replacement', 'destroy'] as const)(
    'discards child metadata after %s',
    async (change) => {
      const { service, sessionsService, appServer } = createService();
      sessionsService.findOne.mockResolvedValue({
        ...session,
        codexSessionId: 'root',
      });
      let notify: (notification: CodexAppServerNotification) => void = () => {
        throw new Error('Not subscribed');
      };
      appServer.onNotification.mockImplementation((handler) => {
        notify = handler;
        return () => undefined;
      });
      let metadataReady: (value: unknown) => void = () => {
        throw new Error('Not requested');
      };
      appServer.request.mockImplementation(async (method) =>
        method === 'thread/read'
          ? new Promise((resolve) => {
              metadataReady = resolve;
            })
          : { data: [] },
      );
      service.onModuleInit();
      try {
        await service.getRuntimeState(7);
        notify({
          method: 'item/completed',
          params: {
            threadId: 'foreign',
            item: {
              type: 'subAgentActivity',
              id: 'foreign-spawn',
              kind: 'started',
              agentThreadId: 'foreign-child',
            },
          },
        });
        expect(
          appServer.request.mock.calls.some(
            ([method]) => method === 'thread/read',
          ),
        ).toBe(false);
        notify({
          method: 'item/completed',
          params: {
            threadId: 'root',
            item: {
              type: 'subAgentActivity',
              id: 'spawn',
              kind: 'started',
              agentThreadId: 'child',
            },
          },
        });
        if (change === 'replacement') {
          sessionsService.findOne.mockResolvedValue({
            ...session,
            codexSessionId: 'new-root',
          });
          await service.getRuntimeState(7);
        } else service.onModuleDestroy();
        const published = jest.fn();
        service.on('event', published);
        metadataReady({ thread: { id: 'child', agentNickname: 'Stale name' } });
        await new Promise(setImmediate);
        expect(published).not.toHaveBeenCalled();
      } finally {
        service.onModuleDestroy();
      }
    },
  );

  it('publishes authoritative routing and payload updates without duplicating incoming messages', () => {
    const { service } = createService();
    const runtime = service as any;
    const events: any[] = [];
    service.on('event', (event: any) => events.push(event));
    const item = {
      id: 'incoming-update',
      kind: 'system',
      timestamp: '2026-10-15T19:48:55.375Z',
      agentMessage: {
        sender: '/root/review',
        messageType: 'message',
        bodyUnavailable: true,
      },
    };
    runtime.upsertLiveItem(7, item, 'message_start', false);
    runtime.upsertLiveItem(
      7,
      {
        ...item,
        content: 'Ready.',
        agentMessage: {
          ...item.agentMessage,
          body: 'Ready.',
          bodyUnavailable: false,
        },
      },
      'message_start',
      true,
    );
    expect(runtime.ensureRuntimeState(7).liveItems).toHaveLength(1);
    expect(
      events.filter((event) => event.type === 'message_start').at(-1).payload.item.agentMessage,
    ).toMatchObject({ body: 'Ready.', bodyUnavailable: false });
    expect(events.some((event) => event.type === 'message_delta')).toBe(false);
  });
  it('renders incoming live agent messages as routed system events while preserving assistant output', () => {
    const { service } = createService();
    const runtime = service as any;
    const raw = {
      id: 'incoming',
      type: 'agent_message',
      author: '/root/review',
      recipient: '/root',
      content: [
        {
          type: 'input_text',
          text: 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/review\nPayload:\nAll checks passed.',
        },
      ],
    };
    const translated = runtime.translateAppServerItem(
      raw,
      new Map(),
      new Map(),
      new Map(),
    );
    const publish = jest
      .spyOn(runtime, 'upsertLiveItem')
      .mockImplementation(() => {});
    runtime.handleItemEvent(7, translated, true);
    expect(publish).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        kind: 'system',
        agentMessage: expect.objectContaining({
          sender: '/root/review',
          messageType: 'result',
          body: 'All checks passed.',
        }),
      }),
      'message_start',
      true,
    );
    const assistant = runtime.translateAppServerItem(
      { id: 'reply', type: 'agentMessage', text: 'My reply.' },
      new Map(),
      new Map(),
      new Map(),
    );
    expect(assistant).toMatchObject({
      type: 'agent_message',
      text: 'My reply.',
    });
  });
  it('keeps raw collaboration receipts separate from the live assistant and scopes them to the owning turn', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const events: Array<{ type: string; payload: { item?: { id: string; kind: string; content?: string } } }> = [];
    service.on('event', event => events.push(event));
    const run = service.submitPrompt(7, 'Check the result');
    await new Promise(setImmediate);
    const item = {
      id: 'handback', type: 'agent_message',
      content: [{ type: 'input_text', text: 'Message Type: FINAL ANSWER\nTask name: /root\nSender: /root/hello one\nPayload:\nHello!' }],
    };
    const notify = (method: string, fields: Record<string, unknown> = {}) => wire.notificationHandler({
      method, params: { threadId: 'thread-1', turnId: 'turn-1', ...fields },
    });
    notify('item/agentMessage/delta', { itemId: 'reply', delta: 'Checking.' });
    notify('rawResponseItem/completed', { item, turnId: 'another-turn' });
    notify('rawResponseItem/completed', { item, threadId: 'another-thread' });
    notify('rawResponseItem/completed', { item: { ...item, id: 'ordinary', type: 'message' } });
    notify('rawResponseItem/completed', { item });
    notify('item/agentMessage/delta', { itemId: 'handback', delta: 'Late transport text' });
    notify('item/completed', { item });
    notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await run;
    expect(events.filter(event => event.type === 'message_start').map(event => event.payload.item)).toEqual([
      expect.objectContaining({ id: 'reply', kind: 'assistant', content: 'Checking.' }),
      expect.objectContaining({ id: 'handback', kind: 'system', content: 'Received a final response from hello one\n\nHello!' }),
    ]);
  });
  it('publishes live context only for owned children, independently of the idle parent and lifecycle', () => {
    const { service } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    const tracker = runtime.tracker(7);
    tracker.upsert(
      'child',
      { model: 'child-model', executionStatus: 'running' },
      '2026-10-12T10:00:00.000Z',
    );
    tracker.upsert(
      'sibling',
      { executionStatus: 'completed' },
      '2026-10-12T10:00:00.000Z',
    );
    const events: any[] = [];
    service.on('event', (event: any) => events.push(event));
    const notify = (
      threadId: string,
      totalTokens: number,
      window: number | null = 200_000,
    ) =>
      runtime.handleSubagentNotification({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          tokenUsage: {
            last: {
              inputTokens: totalTokens - 1000,
              outputTokens: 1000,
              cachedInputTokens: 500,
              totalTokens,
            },
            total: { totalTokens: 9_000_000 },
            modelContextWindow: window,
          },
        },
      });
    notify('unrelated', 100_000);
    notify('root', 100_000);
    expect(events).toHaveLength(0);
    notify('child', 100_000);
    expect(tracker.agents.get('child').contextUsage).toMatchObject({
      model: 'child-model',
      totalTokens: 100_000,
      percentage: 47,
    });
    expect(
      events.find((event) => event.type === 'subagent_lifecycle').payload
        .subagent.contextUsage.percentage,
    ).toBe(47);
    notify('child', 20_000);
    expect(tracker.agents.get('child').contextUsage.percentage).toBe(4);
    expect(tracker.agents.get('child').executionStatus).toBe('running');
    expect(tracker.agents.get('sibling').contextUsage).toBeUndefined();
    expect(state.contextUsage).toBeNull();
    const child = tracker.agents.get('child');
    expect(
      runtime.applySubagentContextUsage(child, {
        contextUsage: null,
        contextUsageUpdatedAt: '2026-10-12T10:00:00.000Z',
      }),
    ).toBe(false);
    expect(child.contextUsage.percentage).toBe(4);
    notify('child', 25_000, null);
    expect(child.contextUsage).toBeNull();
  });
  it('starts an idle parent turn immediately while child agents continue running', async () => {
    const { service } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    state.cachedWorktreePath = '/tmp/project';
    runtime
      .tracker(7)
      .upsert(
        'child',
        { executionStatus: 'running' },
        new Date().toISOString(),
      );
    const run = jest
      .spyOn(runtime, 'runTurnOnAppServer')
      .mockImplementation(async function* () {});
    await service.submitPrompt(7, 'Stop the child and summarize its findings');
    expect(run).toHaveBeenCalledTimes(1);
    expect(state.pendingPrompts).toEqual([]);
    expect(runtime.tracker(7).agents.get('child').executionStatus).toBe(
      'running',
    );
  });

  it('queues a follow-up only until the active parent turn finishes, independent of children', async () => {
    const { service } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    runtime.activeRuns.set(7, { interruptRequested: false });
    runtime
      .tracker(7)
      .upsert(
        'child',
        { executionStatus: 'running' },
        new Date().toISOString(),
      );
    const run = jest.spyOn(runtime, 'runTurnOnAppServer');
    await service.submitPrompt(7, 'Check the tests next');
    expect(run).not.toHaveBeenCalled();
    expect(state.pendingPrompts).toEqual([
      expect.objectContaining({ prompt: 'Check the tests next' }),
    ]);
  });
  it('accepts a child finishing between its status read and interrupt request', async () => {
    const { service, appServer } = createService();
    const runtime = service as any;
    runtime.ensureRuntimeState(7, 'root');
    runtime
      .tracker(7)
      .upsert(
        'child',
        { executionStatus: 'running' },
        new Date().toISOString(),
      );
    appServer.request.mockResolvedValueOnce({
      thread: { turns: [{ id: 'child-turn', status: 'inProgress' }] },
    });
    appServer.request.mockRejectedValueOnce(
      new Error('Turn already completed'),
    );
    appServer.request.mockResolvedValueOnce({
      thread: { turns: [{ id: 'child-turn', status: 'completed' }] },
    });
    await service.interrupt(7);
    expect(runtime.tracker(7).agents.get('child').executionStatus).toBe(
      'completed',
    );
    expect(runtime.subagentBackgroundWork(7)).toHaveLength(0);
  });
  it('steers answers to asynchronous child questions into that child rather than the parent', async () => {
    const { service, appServer } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    runtime
      .tracker(7)
      .upsert(
        'child',
        { displayName: 'Ada', executionStatus: 'running' },
        new Date().toISOString(),
      );
    runtime.receiveCodexAsyncUserInput(
      7,
      {
        type: 'agentMessage',
        id: 'question',
        delivery: 'async',
        text: 'Choose an approach',
        questions: [
          { title: 'Which approach?', options: ['Small patch', 'Refactor'] },
        ],
      },
      'child',
    );
    expect(state.pendingUserInputRequest).toMatchObject({
      agentId: 'child',
      title: 'Ada needs your input',
    });
    appServer.request.mockResolvedValueOnce({
      thread: { turns: [{ id: 'child-turn', status: 'inProgress' }] },
    });
    await service.answerUserInput(
      7,
      'codex-async-user-input:question',
      'accept',
      { 'question-1': 'Small patch' },
    );
    expect(appServer.request).toHaveBeenCalledWith('turn/steer', {
      threadId: 'child',
      expectedTurnId: 'child-turn',
      input: [{ type: 'text', text: 'Which approach?\nAnswer: Small patch' }],
    });
    expect(state.pendingUserInputRequest).toBeNull();
    expect(state.liveItems).toEqual([]);
    expect([...runtime.tracker(7).liveItems.get('child').values()]).toEqual([
      expect.objectContaining({ kind: 'tool_use', toolUseId: 'question' }),
      expect.objectContaining({
        kind: 'tool_result',
        toolUseId: 'question',
        content: JSON.stringify({
          answers: { 'question-1': { answers: ['Small patch'] } },
        }),
      }),
    ]);
  });
  it('keeps child streaming and nested collaboration out of the parent transcript', async () => {
    const { service, sessionsService, historyService } = createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'root',
    });
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    const notify = (method: string, params: unknown) =>
      runtime.handleSubagentNotification({ method, params });
    notify('item/completed', {
      threadId: 'foreign',
      item: {
        id: 'foreign-spawn',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        receiverThreadIds: ['foreign-child'],
      },
    });
    expect(runtime.tracker(7).agents.size).toBe(0);
    notify('item/completed', {
      threadId: 'root',
      item: {
        id: 'spawn',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        receiverThreadIds: ['child'],
        prompt: 'Inspect the tests',
        agentsStates: { child: { status: 'running' } },
      },
    });
    notify('item/agentMessage/delta', {
      threadId: 'child',
      itemId: 'reply',
      delta: 'Found ',
    });
    notify('item/agentMessage/delta', {
      threadId: 'child',
      itemId: 'reply',
      delta: 'a race',
    });
    notify('item/completed', {
      threadId: 'child',
      item: {
        id: 'nested',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        senderThreadId: 'child',
        receiverThreadIds: ['grandchild'],
        prompt: 'Verify the race',
        agentsStates: { grandchild: { status: 'running' } },
      },
    });
    expect(state.liveItems).toEqual([]);
    expect(runtime.tracker(7).agents.get('grandchild').parentAgentId).toBe(
      'child',
    );
    const history = await service.getSubagentHistory(7, 'child');
    expect(history.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'assistant', content: 'Found a race' }),
      ]),
    );
    historyService.getSubagentSnapshot.mockResolvedValueOnce({
      history: [
        { id: 'earlier', kind: 'assistant', content: 'Found a race', timestamp: new Date().toISOString() },
        { id: 'reply', kind: 'assistant', content: 'Found a race and verified it.', timestamp: new Date().toISOString() },
      ],
    });
    const saved = (await service.getSubagentHistory(7, 'child')).history.filter(item => item.kind === 'assistant');
    expect(saved.map(({ id, content }) => [id, content])).toEqual([
      ['earlier', 'Found a race'], ['reply', 'Found a race and verified it.'],
    ]);
    runtime.finishRun(7);
    expect(runtime.subagentBackgroundWork(7)).toHaveLength(2);
    notify('turn/completed', {
      threadId: 'child',
      turn: { status: 'completed' },
    });
    notify('turn/completed', {
      threadId: 'grandchild',
      turn: { status: 'failed' },
    });
    expect(runtime.subagentBackgroundWork(7)).toHaveLength(0);
    expect(runtime.tracker(7).agents.get('grandchild').executionStatus).toBe(
      'error',
    );
  });

  it('rejects history from unowned threads without looking up their rollout', async () => {
    const { service, sessionsService, historyService } = createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'root',
    });
    await expect(
      service.getSubagentHistory(7, '../../private-thread'),
    ).rejects.toThrow('not found in this session');
    expect(historyService.getSubagentSnapshot).not.toHaveBeenCalledWith(
      '../../private-thread',
      expect.anything(),
    );
  });

  it('routes a child permission after the parent turn ends and keeps its denial in the child transcript', async () => {
    const { service } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    runtime
      .tracker(7)
      .upsert(
        'child',
        { executionStatus: 'running' },
        new Date().toISOString(),
      );
    const permission = runtime.requestCodexPermission(
      7,
      'item/commandExecution/requestApproval',
      'child-approval',
      { threadId: 'child', itemId: 'child-command', command: 'touch test.txt' },
    );
    runtime.finishRun(7);
    expect(state.pendingPermissionRequest).toMatchObject({
      agentId: 'child',
      requestId: 'child-approval',
    });
    await service.denyPermission(
      7,
      'child-approval',
      'Use a temporary directory',
    );
    expect(await permission).toEqual({ decision: 'decline' });
    expect(state.pendingPermissionRequest).toBeNull();
    expect(state.liveItems).toEqual([]);
    expect(
      runtime.tracker(7).liveItems.get('child').get('child-command:tool_use')
        .interaction.content,
    ).toEqual({ message: 'Use a temporary directory' });
  });

  it('restores nested agents with a bounded, coalesced history walk and discards stale restores', async () => {
    const { service, historyService } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    const timestamp = '2026-10-12T10:00:00.000Z';
    historyService.getSubagentSnapshot.mockImplementation(
      async (...args: unknown[]) => ({
        history: [],
        path: '/tmp/rollout',
        contextUsage:
          args[0] === 'child'
            ? { totalTokens: 20_000, maxTokens: 200_000, percentage: 4 }
            : undefined,
        contextUsageUpdatedAt: args[0] === 'child' ? timestamp : undefined,
        subagents:
          args[0] === 'root'
            ? [
                {
                  agentId: 'child',
                  agentType: 'explorer',
                  status: 'started',
                  timestamp,
                },
              ]
            : args[0] === 'child'
              ? [
                  {
                    agentId: 'grandchild',
                    agentType: 'worker',
                    status: 'stopped',
                    timestamp,
                  },
                ]
              : [],
      }),
    );
    await Promise.all([
      runtime.restoreSubagents(7, state),
      runtime.restoreSubagents(7, state),
    ]);
    expect(historyService.getSubagentSnapshot).toHaveBeenCalledTimes(3);
    expect(runtime.tracker(7).agents.get('child').contextUsage.percentage).toBe(
      4,
    );
    expect(runtime.tracker(7).agents.get('grandchild').parentAgentId).toBe(
      'child',
    );
    runtime.ensureRuntimeState(7, 'new-root');
    expect(runtime.tracker(7).agents.size).toBe(0);
  });

  it('stops only the selected owned child and confirms its native turn', async () => {
    const { service, appServer, sessionsService } = createService();
    sessionsService.findOne.mockResolvedValue({ ...session, codexSessionId: 'root' });
    const wire = wireAppServerTurn(appServer);
    service.onModuleInit();
    try {
      await service.getRuntimeState(7);
      for (const id of ['child-a', 'child-b']) wire.notificationHandler({ method: 'thread/started', params: {
        thread: { id, source: { subAgent: { thread_spawn: { parent_thread_id: 'root' } } } },
      } });
      appServer.request.mockClear();
      appServer.request.mockResolvedValueOnce({ thread: { turns: [{ id: 'child-turn', status: 'inProgress' }] } })
        .mockResolvedValueOnce({}).mockResolvedValueOnce({ thread: { turns: [{ id: 'child-turn', status: 'interrupted' }] } });
      await service.stopSubagent(7, 'child-a');
      expect(appServer.request).toHaveBeenCalledWith('turn/interrupt', { threadId: 'child-a', turnId: 'child-turn' }, 5000);
      expect(appServer.request).toHaveBeenCalledTimes(3);
      const state = await service.getRuntimeState(7);
      expect(state.backgroundWork?.map(item => item.id)).toEqual(['subagent:child-b']);
      await expect(service.stopSubagent(7, 'not-owned')).rejects.toThrow('no longer');
    } finally { service.onModuleDestroy(); }
  });

  it('fails cleanup until every active child turn is confirmed stopped', async () => {
    const { service, appServer } = createService();
    const runtime = service as any;
    runtime.ensureRuntimeState(7, 'root');
    runtime
      .tracker(7)
      .upsert(
        'child',
        { executionStatus: 'running' },
        new Date().toISOString(),
      );
    appServer.request.mockRejectedValueOnce(new Error('Codex disconnected'));
    await expect(service.cleanupSession(7)).rejects.toThrow(
      'Codex disconnected',
    );
    expect(runtime.subagentTrackers.has(7)).toBe(true);
    appServer.request.mockResolvedValue({
      thread: { turns: [{ id: 'child-turn', status: 'interrupted' }] },
    });
    await service.cleanupSession(7);
    expect(runtime.subagentTrackers.has(7)).toBe(false);
  });

  it('does not restore abandoned rollout turns as live work or resurrect them on inspector reads', async () => {
    const { service, historyService, sessionsService, appServer } =
      createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'root',
    });
    const timestamp = '2026-10-12T10:00:00.000Z';
    historyService.getSubagentSnapshot.mockImplementation(
      async (...args: unknown[]) => ({
        history: [],
        path: '/tmp/rollout',
        timestamp,
        executionStatus: args[0] === 'finished' ? 'completed' : 'running',
        subagents:
          args[0] === 'root'
            ? ['abandoned', 'finished', 'missing'].map((agentId) => ({
                agentId,
                agentType: 'worker',
                status: 'started',
                executionStatus: 'running',
                timestamp,
              }))
            : [],
      }),
    );
    const snapshot =
      historyService.getSubagentSnapshot.getMockImplementation()!;
    historyService.getSubagentSnapshot.mockImplementation(
      async (...args: unknown[]) =>
        args[0] === 'missing' ? null : snapshot(...args),
    );
    await runtime.restoreSubagents(7, state);
    for (const id of ['abandoned', 'missing']) {
      expect(runtime.tracker(7).agents.get(id)).toMatchObject({
        status: 'stopped',
        executionStatus: 'interrupted',
        completedAt: expect.any(String),
      });
    }
    expect(runtime.tracker(7).agents.get('finished').executionStatus).toBe(
      'completed',
    );
    expect(runtime.subagentBackgroundWork(7)).toEqual([]);
    expect(runtime.toRuntimeStatePayload(7, state).canInterrupt).toBe(false);
    expect(appServer.addRef).not.toHaveBeenCalled();
    const history = await service.getSubagentHistory(7, 'abandoned');
    expect(history.subagent.executionStatus).toBe('interrupted');
    expect(runtime.subagentBackgroundWork(7)).toEqual([]);
  });

  it('preserves a live child that starts while its saved history is being restored', async () => {
    const { service, historyService } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'root');
    const timestamp = '2026-10-12T10:00:00.000Z';
    historyService.getSubagentSnapshot.mockImplementation(
      async (...args: unknown[]) => {
        if (args[0] === 'child') {
          runtime.handleSubagentNotification({
            method: 'turn/started',
            params: { threadId: 'child' },
          });
        }
        return {
          history: [],
          path: '/tmp/rollout',
          executionStatus: 'running',
          timestamp,
          subagents:
            args[0] === 'root'
              ? [
                  {
                    agentId: 'child',
                    agentType: 'worker',
                    status: 'started',
                    executionStatus: 'running',
                    timestamp,
                  },
                ]
              : [],
        };
      },
    );
    await runtime.restoreSubagents(7, state);
    expect(runtime.tracker(7).agents.get('child').executionStatus).toBe(
      'running',
    );
    expect(runtime.subagentBackgroundWork(7)).toHaveLength(1);
  });

  it('does not treat newly discovered historical descendants as live work', async () => {
    const { service, historyService, sessionsService } = createService();
    const runtime = service as any;
    runtime.ensureRuntimeState(7, 'root');
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'root',
    });
    const timestamp = '2026-10-12T10:00:00.000Z';
    runtime
      .tracker(7)
      .upsert('child', { executionStatus: 'completed' }, timestamp);
    historyService.getSubagentSnapshot.mockResolvedValue({
      history: [],
      path: '/tmp/rollout',
      subagents: [
        {
          agentId: 'grandchild',
          agentType: 'worker',
          status: 'started',
          timestamp,
        },
      ],
    });
    await service.getSubagentHistory(7, 'child');
    expect(runtime.tracker(7).agents.get('grandchild')).toMatchObject({
      parentAgentId: 'child',
      status: 'stopped',
      executionStatus: 'interrupted',
    });
    expect(runtime.subagentBackgroundWork(7)).toEqual([]);
  });

  it('repairs sidebar activity on every snapshot, including an already restored idle session', async () => {
    const { service, historyService, sessionsService, hooksService } =
      createService();
    const runtime = service as any;

    jest
      .spyOn(runtime, 'refreshCodexPlanUsage')
      .mockImplementation(async () => undefined);
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'root',
    });
    historyService.getSubagentSnapshot.mockResolvedValue({
      history: [],
      subagents: [],
      path: '/tmp/rollout',
    });
    const state = await service.getRuntimeState(7);
    expect(state).toMatchObject({ runPhase: 'idle', backgroundWork: [] });
    expect(hooksService.updateRuntimeActivity).toHaveBeenLastCalledWith(
      7,
      {
        activityStatus: 'idle',
        actionKind: null,
        actionLabel: null,
        backgroundActive: false,
      },
      { authoritative: true, provider: 'codex' },
    );
    hooksService.updateRuntimeActivity.mockClear();
    await service.getSnapshot(7);
    expect(hooksService.updateRuntimeActivity).toHaveBeenCalledTimes(1);
    expect(historyService.getSubagentSnapshot).toHaveBeenCalledTimes(1);
    expect(hooksService.updateRuntimeActivity).toHaveBeenLastCalledWith(
      7,
      {
        activityStatus: 'idle',
        actionKind: null,
        actionLabel: null,
        backgroundActive: false,
      },
      { authoritative: true, provider: 'codex' },
    );
  });

  it('does not dispatch a turn after cleanup cancels initialization', async () => {
    const { service, appServer } = createService();
    wireAppServerTurn(appServer);
    let releaseReady!: () => void;
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    appServer.ensureReady.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseReady = resolve;
          entered();
        }),
    );
    const prompt = service.submitPrompt(7, 'Old checkout');
    await entering;
    const cleanup = service.cleanupSession(7);
    releaseReady();
    await Promise.all([prompt, cleanup]);
    expect(
      appServer.request.mock.calls.some(
        (call: unknown[]) => call[0] === 'turn/start',
      ),
    ).toBe(false);
  });

  it('waits for an in-flight turn/start and confirms its server shutdown before cleanup completes', async () => {
    const { service, appServer } = createService();
    wireAppServerTurn(appServer);
    let entered!: () => void;
    let release!: () => void;
    const starting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    appServer.request.mockImplementation(async (method: string) => {
      if (method === 'model/list')
        return { data: [{ id: 'gpt-test', isDefault: true }] };
      if (method === 'thread/start') return { thread: { id: 'thread-1' } };
      if (method === 'turn/start') {
        entered();
        await gate;
        return { turn: { id: 'turn-1' } };
      }
      if (method === 'thread/read')
        return { thread: { turns: [{ id: 'turn-1', status: 'interrupted' }] } };
      return {};
    });
    const prompt = service.submitPrompt(7, 'Old checkout');
    await starting;
    const cleanup = service.cleanupSession(7);
    release();
    await Promise.all([prompt, cleanup]);
    expect(appServer.request).toHaveBeenCalledWith(
      'turn/interrupt',
      { threadId: 'thread-1', turnId: 'turn-1' },
      5_000,
    );
    expect(appServer.request).toHaveBeenCalledWith(
      'thread/read',
      { threadId: 'thread-1', includeTurns: true },
      2_000,
    );
  });

  it('retains an unconfirmed server turn so failed shutdown can be retried', async () => {
    const { service, appServer } = createService();
    const runtime = service as any;
    runtime.activeRuns.set(7, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      turnReadyPromise: Promise.resolve(),
      completionPromise: Promise.resolve(),
      abortController: new AbortController(),
      permissionRequests: new Map(),
      userInputRequests: new Map(),
      interruptRequested: false,
    });
    appServer.request.mockRejectedValue(new Error('Codex disconnected'));
    await expect(service.cleanupSession(7)).rejects.toThrow(
      'Codex disconnected',
    );
    expect(runtime.unconfirmedStops.has(7)).toBe(true);
    service.reactivateSession(7);
    await expect(service.submitPrompt(7, 'Continue')).rejects.toThrow(
      'previous turn stopped',
    );
    runtime.activeRuns.delete(7);
    appServer.request.mockImplementation(async (method: string) =>
      method === 'thread/read'
        ? { thread: { turns: [{ id: 'turn-1', status: 'interrupted' }] } }
        : {},
    );
    await service.cleanupSession(7);
    expect(runtime.unconfirmedStops.has(7)).toBe(false);
  });

  it('keeps a timed-out stop actionable and preserves the queue until stop retry confirms', async () => {
    const { service, appServer, sessionsService, hooksService } =
      createService();
    const runtime = service as any;
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'thread-1',
    });
    const state = runtime.ensureRuntimeState(7, 'thread-1');
    state.cachedWorktreePath = '/tmp/project';

    const wire = wireAppServerTurn(appServer);
    let rejectRead!: (error: Error) => void;
    const read = new Promise((_, reject) => {
      rejectRead = reject;
    });
    let readStarted!: () => void;
    const reading = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let confirmed = false;
    let turns = 0;
    appServer.request.mockImplementation(async (method: string) => {
      if (method === 'model/list')
        return { data: [{ id: 'gpt-test', isDefault: true }] };
      if (method === 'turn/start') return { turn: { id: `turn-${++turns}` } };
      if (method === 'thread/read') {
        if (confirmed)
          return {
            thread: { turns: [{ id: 'turn-1', status: 'interrupted' }] },
          };
        readStarted();
        return read;
      }
      return {};
    });
    const states: any[] = [];
    const completions: unknown[] = [];
    service.on('event', (event: any) => {
      if (event.type === 'run_state') states.push({ ...event.payload });
      if (event.type === 'complete') completions.push(event);
    });

    const running = service.submitPrompt(7, 'active turn');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await service.submitPrompt(7, 'queued follow-up');
    const queued = state.pendingPrompts[0];
    const stoppingStateIndex = states.length;
    const stopping = service.interrupt(7);
    const rejected = expect(stopping).rejects.toThrow('thread/read');
    await reading;
    await running;
    expect(runtime.activeRuns.has(7)).toBe(false);
    rejectRead(
      new Error(
        'codex app-server request "thread/read" timed out after 2000ms',
      ),
    );
    await rejected;

    expect(await service.getRuntimeState(7)).toMatchObject({
      runPhase: 'waiting',
      sessionState: 'requires_action',
      canInterrupt: true,
      queuePaused: true,
      lastError: expect.stringMatching(/Retry stopping.*thread\/read/),
      pendingPrompts: [queued],
    });
    expect(
      states
        .slice(stoppingStateIndex)
        .every((state) => state.canInterrupt && state.runPhase !== 'idle'),
    ).toBe(true);
    expect(completions).toHaveLength(0);
    expect(hooksService.updateRuntimeActivity).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        activityStatus: 'waiting',
        actionLabel: expect.stringContaining('stop'),
      }),
      { authoritative: true, provider: 'codex' },
    );
    await expect(service.resumePendingPrompts(7)).rejects.toThrow(
      'Retry stopping',
    );
    expect(state.pendingPrompts).toEqual([queued]);
    expect(state.queuePaused).toBe(true);
    expect(turns).toBe(1);

    confirmed = true;
    await service.interrupt(7);
    expect(runtime.unconfirmedStops.has(7)).toBe(false);
    expect(await service.getRuntimeState(7)).toMatchObject({
      runPhase: 'idle',
      canInterrupt: false,
      lastError: null,
      queuePaused: true,
      pendingPrompts: [queued],
    });
    expect(completions).toHaveLength(1);
    await service.resumePendingPrompts(7);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(turns).toBe(2);
    expect(state).toMatchObject({
      runPhase: 'running',
      queuePaused: false,
      pendingPrompts: [],
      lastError: null,
    });
    wire.notificationHandler({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-2', status: 'completed' },
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state.runPhase).toBe('idle');
  });

  it.each(['resume', 'completion'])(
    'does not requeue uncertain work when dispatch after %s rejects',
    async (trigger) => {
      const { service, appServer } = createService();
      const runtime = service as any;
      const state = runtime.ensureRuntimeState(7);
      const wire = wireAppServerTurn(appServer);
      let running: Promise<void> | undefined;
      if (trigger === 'completion') {
        running = service.submitPrompt(7, 'active turn');
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const queued = [
        {
          id: 'first',
          prompt: 'first prompt',
          queuedAt: '2026-10-23T11:00:00Z',
          images: [{ mediaType: 'image/png', data: 'image' }],
        },
        {
          id: 'second',
          prompt: 'second prompt',
          queuedAt: '2026-10-23T11:01:00Z',
        },
      ];
      state.pendingPrompts = queued;
      state.queuePaused = trigger === 'resume';
      const submit = jest
        .spyOn(service, 'submitPrompt')
        .mockRejectedValueOnce(new Error('submission outcome unavailable'))
        .mockResolvedValueOnce(undefined);
      if (trigger === 'resume') await service.resumePendingPrompts(7);
      else {
        wire.notificationHandler({
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
            turn: { id: 'turn-1', status: 'completed' },
          },
        });
        await running;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(state).toMatchObject({
        pendingPrompts: [queued[1]],
        queuePaused: true,
        runPhase: 'error',
        lastError: expect.stringMatching(
          /submission outcome unavailable.*not been requeued/,
        ),
      });
      await service.resumePendingPrompts(7);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(submit).toHaveBeenNthCalledWith(
        2,
        7,
        queued[1].prompt,
        undefined,
        undefined,
      );
      expect(state.pendingPrompts).toEqual([]);
      expect(state.queuePaused).toBe(false);
      expect(state.lastError).toBeNull();
    },
  );

  it.each(['resume', 'completion'])(
    'retains queued work when stop becomes unconfirmed before scheduled %s dispatch',
    async (trigger) => {
      const { service, appServer } = createService();
      const runtime = service as any;
      const state = runtime.ensureRuntimeState(7);
      const wire = wireAppServerTurn(appServer);
      let running: Promise<void> | undefined;
      if (trigger === 'completion') {
        running = service.submitPrompt(7, 'active turn');
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const queued = [
        {
          id: 'first',
          prompt: 'first prompt',
          queuedAt: '2026-10-23T11:00:00Z',
          images: [{ mediaType: 'image/png', data: 'image' }],
        },
        {
          id: 'second',
          prompt: 'second prompt',
          queuedAt: '2026-10-23T11:01:00Z',
        },
      ];
      state.pendingPrompts = queued;
      state.queuePaused = trigger === 'resume';
      const submit = jest
        .spyOn(service, 'submitPrompt')
        .mockResolvedValue(undefined);
      if (trigger === 'resume') await service.resumePendingPrompts(7);
      else {
        wire.notificationHandler({
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
            turn: { id: 'turn-1', status: 'completed' },
          },
        });
        await running;
      }
      runtime.unconfirmedStops.set(7, {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(submit).not.toHaveBeenCalled();
      expect(state).toMatchObject({
        pendingPrompts: queued,
        queuePaused: true,
        canInterrupt: true,
        runPhase: 'waiting',
        lastError: expect.stringContaining('Retry stopping'),
      });
    },
  );

  it('never requeues an executed queued turn when turn-change cleanup rejects', async () => {
    const capture = {
      id: 'capture',
      sessionId: 7,
      provider: 'codex',
      root: '/tmp/project',
      startedAt: '2026-10-23T11:00:00Z',
      cwd: '/tmp/project',
      accepting: true,
      tools: new Map(),
      commands: new Map(),
      evidenceBytes: 0,
      claudeTools: new Map(),
    };
    const turnChanges = {
      begin: jest.fn<TurnChangesService['begin']>().mockResolvedValue(capture),
      startCommand: jest.fn(),
      endCommand: jest.fn(),
      finish: jest
        .fn<TurnChangesService['finish']>()
        .mockRejectedValue(new Error('capture cleanup failed')),
    };
    const { service, appServer } = createService(undefined, turnChanges);
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'thread-1');
    state.cachedWorktreePath = '/tmp/project';
    const wire = wireAppServerTurn(appServer);
    const queued = [
      {
        id: 'executed',
        prompt: sessionAgentPrompt('perform the side effect', { sessionId: 9 }, 'message'),
        agentMessage: true,
        queuedAt: '2026-10-23T11:00:00Z',
      },
      {
        id: 'remaining',
        prompt: 'different follow-up',
        queuedAt: '2026-10-23T11:01:00Z',
      },
    ];
    const results: unknown[] = [];
    service.on('event', (event: any) => {
      if (event.type === 'tool_result') results.push(event);
    });
    state.pendingPrompts = queued;
    state.queuePaused = true;
    await service.resumePendingPrompts(7);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(wire.turnStartParams).toMatchObject({
      input: [{ type: 'text', text: expect.any(String) }],
    });
    const firstInput = (wire.turnStartParams as { input: { text: string }[] }).input[0].text;
    expect(splitSessionAgentPrompt(firstInput)).toMatchObject({
      text: 'perform the side effect', sender: { session: { sessionId: 9 }, startsTurn: true },
    });
    wire.notificationHandler({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          id: 'side-effect',
          type: 'commandExecution',
          command: 'touch output',
          status: 'completed',
          exitCode: 0,
        },
      },
    });
    wire.notificationHandler({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-1', status: 'completed' },
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(results).toHaveLength(1);
    expect(turnChanges.finish).toHaveBeenCalledWith(capture, 'thread-1');
    expect(state).toMatchObject({
      pendingPrompts: [queued[1]],
      queuePaused: true,
      runPhase: 'error',
      lastError: expect.stringMatching(
        /capture cleanup failed.*not been requeued/,
      ),
    });
    expect(runtime.activeRuns.has(7)).toBe(false);
    turnChanges.finish.mockResolvedValueOnce(undefined);
    await service.resumePendingPrompts(7);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      appServer.request.mock.calls
        .filter(([method]) => method === 'turn/start')
        .map(([, params]) => (params as any).input),
    ).toEqual([
      [{ type: 'text', text: firstInput }],
      [{ type: 'text', text: queued[1].prompt }],
    ]);
    wire.notificationHandler({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-1', status: 'completed' },
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state).toMatchObject({ pendingPrompts: [], runPhase: 'idle' });
  });

  it('keeps element context text beside native localImage inputs containing the actual bytes', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const prompt = 'Align ❶. Image 1 is element-one.jpg; image 2 is element-two.jpg.';
    const images = [{ mediaType: 'image/jpeg' as const, data: '/9j/one=' }, { mediaType: 'image/png' as const, data: 'iVBORw0KGgo=' }];
    await service.submitPrompt(7, prompt, undefined, images, { waitForCompletion: false });
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let attempt = 0; attempt < 100 && !wire.turnStartParams; attempt++) await new Promise<void>(resolve => setTimeout(resolve, 10));
    const params = wire.turnStartParams;
    if (!params || typeof params !== 'object' || !('input' in params) || !Array.isArray(params.input)) throw new Error('Missing native turn input');
    expect(params.input[0]).toEqual({ type: 'text', text: prompt });
    for (let index = 0; index < images.length; index++) {
      const input: unknown = params.input[index + 1];
      if (!input || typeof input !== 'object' || !('path' in input) || typeof input.path !== 'string') throw new Error('Missing native image input');
      expect(input).toMatchObject({ type: 'localImage' });
      expect(await readFile(input.path)).toEqual(Buffer.from(images[index]!.data, 'base64'));
    }
    wire.notificationHandler({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
    await new Promise<void>(resolve => setImmediate(resolve));
  });

  it('acknowledges desktop sends while retaining the running turn and streaming lifecycle', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    await service.submitPrompt(7, 'Keep working', undefined, undefined, { waitForCompletion: false });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(wire.turnStartParams).toMatchObject({ input: [{ type: 'text', text: 'Keep working' }] });
    expect(await service.getRuntimeState(7)).toMatchObject({ runPhase: 'running', canInterrupt: true });
    wire.notificationHandler({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'reply', delta: 'Still working' },
    });
    expect((await service.getRuntimeState(7)).liveItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'assistant', content: 'Still working' }),
    ]));
    wire.notificationHandler({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await service.getRuntimeState(7)).toMatchObject({ runPhase: 'idle', canInterrupt: false });
  });

  it('fences tracked desktop dispatch and acknowledges only the native turn/start reply', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const original = appServer.request.getMockImplementation()!;
    const beforeDispatch = jest.fn();
    const onAccepted = jest.fn();
    let release!: (reply: { turn: { id: string } }) => void;
    let started!: () => void;
    const startedRequest = new Promise<void>(done => { started = done; });
    appServer.request.mockImplementation(async (method, params) => {
      if (method !== 'turn/start') return original(method, params);
      expect(beforeDispatch).toHaveBeenCalledTimes(1);
      started();
      return new Promise(done => { release = done; });
    });
    try {
      const send = service.submitPrompt(7, 'Verify delivery', undefined, undefined, {
        waitForCompletion: false, beforeDispatch, onAccepted,
      });
      await startedRequest;
      expect(onAccepted).not.toHaveBeenCalled();
      wire.notificationHandler({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } });
      expect(onAccepted).not.toHaveBeenCalled();
      release({ turn: { id: 'turn-1' } });
      await send;
      expect(onAccepted).toHaveBeenCalledTimes(1);
      expect(onAccepted).toHaveBeenCalledWith('running');
      wire.notificationHandler({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
    } finally {
      service.onModuleDestroy();
    }
  });

  it.each(['live', 'queued', 'existing queue', 'explicit', 'rejected', 'rejected explicit', 'unknown'] as const)(
    'delivers an agent follow-up with %s steering',
    async (delivery) => {
      const { service, appServer } = createService();
      const wire = wireAppServerTurn(appServer);
      const initial = service.submitPrompt(7, 'Initial assignment');
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (delivery === 'existing queue' || delivery === 'explicit')
        await service.submitPrompt(7, 'Earlier queued work');
      const accepted = jest.fn();
      if (delivery === 'rejected' || delivery === 'rejected explicit') {
        appServer.request.mockRejectedValueOnce(
          new CodexAppServerResponseError('Active turn cannot be steered.', -32600),
        );
      } else if (delivery === 'unknown') {
        appServer.request.mockRejectedValueOnce(new Error('Request timed out'));
      }
      try {
        const sent = service.submitPrompt(7, 'Focus on the failing test', undefined, undefined, {
          waitForCompletion: false,
          preferSteering: true,
          requireSteering: delivery === 'explicit' || delivery === 'rejected explicit',
          queue: delivery === 'queued',
          onAccepted: accepted,
        });
        if (delivery === 'unknown') {
          await expect(sent).rejects.toThrow('Request timed out');
          expect(accepted).not.toHaveBeenCalled();
        } else if (delivery === 'rejected explicit') {
          await expect(sent).rejects.toThrow('No active turn can accept live steering.');
          expect(accepted).not.toHaveBeenCalled();
        } else {
          await sent;
          expect(accepted).toHaveBeenCalledWith(delivery === 'live' || delivery === 'explicit' ? 'steered' : 'queued');
        }
        const steers = appServer.request.mock.calls.filter(([method]) => method === 'turn/steer');
        expect(steers).toEqual(delivery === 'queued' || delivery === 'existing queue' ? [] : [['turn/steer', {
          threadId: 'thread-1',
          expectedTurnId: 'turn-1',
          input: [{ type: 'text', text: 'Focus on the failing test' }],
        }]]);
        expect((await service.getRuntimeState(7)).pendingPrompts.map(({ prompt }) => prompt))
          .toEqual({
            live: [],
            queued: ['Focus on the failing test'],
            'existing queue': ['Earlier queued work', 'Focus on the failing test'],
            explicit: ['Earlier queued work'],
            rejected: ['Focus on the failing test'],
            'rejected explicit': [],
            unknown: [],
          }[delivery]);
        expect(appServer.request.mock.calls.filter(([method]) => method === 'turn/start')).toHaveLength(1);
      } finally {
        await service.clearPendingPrompts(7);
        wire.notificationHandler({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        });
        await initial;
        service.onModuleDestroy();
      }
    },
  );

  it('uses durable delegation options and queues a second send racing the cold first turn', async () => {
    const { service, appServer, sessionsService } = createService();
    const delegated = {
      ...session,
      agentSelection: { provider: 'codex', model: 'gpt-test', reasoningEffort: 'high' },
    };
    sessionsService.findOne.mockResolvedValue(delegated);
    const wire = wireAppServerTurn(appServer);
    const first = jest.fn();
    const second = jest.fn();
    const running = service.submitPrompt(7, 'first', undefined, undefined, { onAccepted: first });
    try {
      await service.submitPrompt(7, 'second', undefined, undefined, {
        waitForCompletion: false, preferSteering: true, onAccepted: second,
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(first).toHaveBeenCalledWith('running');
      expect(second).toHaveBeenCalledWith('queued');
      expect(appServer.request).toHaveBeenCalledWith('thread/start', expect.objectContaining({
        model: 'gpt-test', modelReasoningEffort: 'high',
      }));
      expect(wire.turnStartParams).toMatchObject({ input: [{ type: 'text', text: 'first' }] });
      expect((await service.getRuntimeState(7)).pendingPrompts).toMatchObject([{ prompt: 'second' }]);
    } finally {
      await service.clearPendingPrompts(7);
      wire.notificationHandler({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
      });
      await running;
      service.onModuleDestroy();
    }
  });

  it('rejects an unaccepted desktop send without starting a turn', async () => {
    const { service, appServer } = createService();
    await service.cleanupSession(7);
    await expect(service.submitPrompt(7, 'Closed', undefined, undefined, { waitForCompletion: false }))
      .rejects.toThrow('closed');
    expect(appServer.request).not.toHaveBeenCalledWith('turn/start', expect.anything());
  });

  it('exposes native slot ownership until idle change capture finishes', async () => {
    let release!: () => void;
    const cleanup = new Promise<void>((done) => {
      release = done;
    });
    const { service, appServer } = createService(undefined, {
      begin: () => Promise.resolve(undefined),
      finish: async () => {
        await cleanup;
        return undefined;
      },
    });
    const wire = wireAppServerTurn(appServer);
    try {
      const run = service.submitPrompt(7, 'Run checks');
      await new Promise<void>((resolve) => setImmediate(resolve));
      wire.notificationHandler({
        method: 'turn/completed',
        params: {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'completed' },
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await service.getRuntimeState(7)).runPhase).toBe('idle');
      const pending = service.pendingTurnRelease(7);
      expect(pending).toBeDefined();
      release();
      await Promise.all([pending, run]);
      expect(service.pendingTurnRelease(7)).toBeUndefined();
    } finally {
      release();
      service.onModuleDestroy();
    }
  });

  it('publishes cleanup failures after a desktop send was acknowledged', async () => {
    const turnChanges = {
      begin: jest.fn<TurnChangesService['begin']>().mockResolvedValue(undefined),
      finish: jest.fn<TurnChangesService['finish']>().mockRejectedValue(new Error('capture cleanup failed')),
    };
    const { service, appServer } = createService(undefined, turnChanges);
    const wire = wireAppServerTurn(appServer);
    await service.submitPrompt(7, 'Do the work', undefined, undefined, { waitForCompletion: false });
    await new Promise<void>((resolve) => setImmediate(resolve));
    wire.notificationHandler({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await service.getRuntimeState(7)).toMatchObject({ runPhase: 'error', lastError: 'capture cleanup failed', canInterrupt: false });
  });

  it('accepts a new prompt after reactivation and reloads the task’s current environment', async () => {
    const { service, sessionsService } = createService();
    (service as any).ensureRuntimeState(7).cachedWorktreePath =
      '/tmp/previous-environment';
    const run = jest
      .spyOn(service as any, 'runTurnOnAppServer')
      .mockImplementation(async function* () {});
    await service.cleanupSession(7);
    service.reactivateSession(7);
    await service.submitPrompt(7, 'Continue the investigation');
    expect(sessionsService.findOne).toHaveBeenCalledWith(7);
    expect(run.mock.calls[0]?.slice(0, 6)).toEqual([
      7,
      expect.anything(),
      '/tmp/project',
      expect.anything(),
      expect.anything(),
      undefined,
    ]);
  });

  it('rechecks checkout ownership before dispatching a queued or direct prompt', async () => {
    const { service, sessionsService, appServer } = createService();
    sessionsService.assertSessionWorkspaceLinked.mockRejectedValue(
      new Error('Restore this task’s branch'),
    );
    appServer.request.mockResolvedValue({ thread: { id: 'thread-1' } });
    appServer.request.mockResolvedValueOnce({
      data: [{ id: 'gpt-test', isDefault: true }],
    });
    await service.submitPrompt(7, 'Continue');
    expect(
      appServer.request.mock.calls.some(([method]) => method === 'turn/start'),
    ).toBe(false);
    expect((service as any).runtimeStates.get(7).lastError).toContain(
      'Restore',
    );
  });

  it('rejects a stale initialization after cleanup and reactivation', async () => {
    const { service, sessionsService } = createService();
    let release!: (value: typeof session) => void;
    sessionsService.findOne.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const run = jest.spyOn(service as any, 'runTurnOnAppServer');
    const pending = service.submitPrompt(7, 'Old prompt');
    const rejected = expect(pending).rejects.toThrow('closed');
    await service.cleanupSession(7);
    service.reactivateSession(7);
    release(session);
    await rejected;
    expect(run).not.toHaveBeenCalled();
    expect((service as any).runtimeStates.has(7)).toBe(false);
  });

  it.each([
    { query: 'legacy query' },
    { query: '', action: { type: 'search', query: 'structured query' } },
    {
      query: 'first',
      action: { type: 'search', queries: ['first', 'second'] },
    },
  ])(
    'publishes web search input and completion while the turn is still running: %j',
    (raw) => {
      const { service } = createService();
      const runtime = service as any;
      const state = runtime.ensureRuntimeState(7);
      state.runPhase = 'running';
      const emit = jest.spyOn(runtime, 'emitEvent');
      const translate = (input: unknown) =>
        runtime.translateAppServerItem(input, new Map(), new Map(), new Map());
      runtime.handleCodexEvent(
        7,
        state,
        {
          type: 'item.started',
          item: translate({ id: 'search-1', type: 'webSearch', query: '' }),
        },
        '/tmp/project',
      );
      expect(state.liveItems).toHaveLength(1);
      runtime.handleCodexEvent(
        7,
        state,
        {
          type: 'item.completed',
          item: translate({ id: 'search-1', type: 'webSearch', ...raw }),
        },
        '/tmp/project',
      );
      expect(state.runPhase).toBe('running');
      expect(state.liveItems).toHaveLength(2);
      expect(state.liveItems[0].toolInput.query).toBe(
        'action' in raw
          ? 'queries' in raw.action
            ? 'first\nsecond'
            : 'structured query'
          : 'legacy query',
      );
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tool_use',
          payload: expect.objectContaining({ item: state.liveItems[0] }),
        }),
      );
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tool_result',
          payload: expect.objectContaining({
            item: expect.objectContaining({
              toolUseId: 'search-1',
              content: '',
            }),
          }),
        }),
      );
    },
  );

  const session = {
    id: 7,
    repoId: 1,
    workspaceId: null as number | null,
    worktreePath: '/tmp/project',
    codexSessionId: '-1',
    planMode: false as boolean | null,
  };

  function createService(
    defaults: {
      model: string | null;
      reasoningEffort: string | null;
      fastMode?: boolean;
    } = { model: null, reasoningEffort: null },
    turnChanges?: Pick<TurnChangesService, 'begin' | 'finish'>,
    leadCheckout?: OrchestratorCheckout,
  ) {
    const sessionsService = {
      assertSessionWorkspaceLinked: jest.fn().mockResolvedValue(undefined),
      findOne: jest
        .fn<() => Promise<typeof session>>()
        .mockResolvedValue(session),
      updateStatus: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
      markCompletionUnreviewed: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
      updateCodexSessionId: jest
        .fn<() => Promise<unknown>>()
        .mockResolvedValue({}),
      replaceEditedConversation: jest.fn(),
      updatePlanMode: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
      updateSessionAgentSelection: jest.fn(),
    };
    const authService = {
      getFastStatus: jest.fn<() => Promise<unknown>>().mockResolvedValue({
        installed: true,
        authenticated: true,
        authMethod: 'oauth',
        version: null,
      }),
      getStatus: jest.fn<() => Promise<unknown>>().mockResolvedValue({
        installed: true,
        authenticated: true,
        authMethod: 'oauth',
        version: 'codex 1.0.0',
      }),
    };
    const historyService = {
      getThreadTurns: jest.fn<() => Promise<any[]>>().mockResolvedValue([]),
      getSubagentSnapshot: jest
        .fn<() => Promise<any>>()
        .mockResolvedValue(null),
      getHistory: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      waitForHistory: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      rewindHistory: jest
        .fn<() => Promise<{ threadId: string; beforeTurnId: string }>>()
        .mockResolvedValue({
          threadId: 'source-thread',
          beforeTurnId: 'turn-2',
        }),
      forkHistory: jest.fn<() => Promise<unknown>>().mockResolvedValue({
        threadId: 'source-thread',
        lastTurnId: 'turn-1',
        draft: null,
        anchorExcerpt: 'answer',
      }),
    };
    const hooksService = {
      updateRuntimeActivity: jest.fn(),
    };
    const titleService = {
      generate: jest.fn<() => Promise<string | null>>().mockResolvedValue(null),
      isAutoGeneratedName: jest.fn(() => false),
    };
    const appServer = {
      restartIfBinaryChanged: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      prewarm: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      request: jest
        .fn<(method: string, params: unknown, timeoutMs?: number) => Promise<unknown>>()
        .mockResolvedValue({ data: [] }),
      addRef: jest.fn(),
      release: jest.fn(),
      ensureReady: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      onNotification: jest.fn<(handler: (notification: CodexAppServerNotification) => void) => () => void>(() => () => undefined),
      onRequest: jest.fn(() => () => undefined),
      respondToRequest: jest.fn(),
      rejectRequest: jest.fn(),
    };
    const mcpAgentTokens = {
      ensureToken: jest
        .fn<(sessionId: number) => Promise<string>>()
        .mockResolvedValue('evx_codex_test'),
    };
    const interactionRows: Record<string, unknown>[] = [];
    const db = {
      select: () => ({ from: () => ({ where: async () => interactionRows }) }),
      insert: () => ({
        values: (row: Record<string, unknown>) => ({
          onConflictDoUpdate: async () => {
            interactionRows.push(row);
          },
        }),
      }),
    };

    return {
      service: new CodexRuntimeService(
        sessionsService as never,
        authService as never,
        historyService as never,
        appServer as never,
        hooksService as never,
        titleService as never,
        {
          getAgentProviderDefaults: () => defaults,
        } as never,
        mcpAgentTokens as never,
        db as never,
        turnChanges as never,
        leadCheckout,
      ),
      sessionsService,
      authService,
      appServer,
      hooksService,
      historyService,
      mcpAgentTokens,
      interactionRows,
    };
  }

  function wireAppServerTurn(
    appServer: ReturnType<typeof createService>['appServer'],
    response?: {
      threadPolicy: Record<string, unknown>;
      turnError?: Error;
      earlyStart?: boolean;
    },
  ) {
    let notificationHandler:
      | ((notification: { method: string; params: unknown }) => void)
      | null = null;
    let requestHandler: unknown = null;
    let threadStartParams: unknown = null;
    let turnStartParams: unknown = null;

    appServer.onNotification.mockImplementation((handler) => {
      notificationHandler = handler;
      return () => undefined;
    });
    appServer.onRequest.mockImplementation((handler) => {
      requestHandler = handler;
      return () => undefined;
    });
    appServer.request.mockImplementation(
      async (method: string, params: unknown) => {
        if (method === 'model/list')
          return { data: [{ id: 'gpt-test', isDefault: true }] };
        if (method === 'config/read') return { config: { mcp_servers: { external: {} } } };
        if (method === 'mcpServerStatus/list') return { data: [{name:'elevenex',tools:{lead_board:{}}}] };
        if (
          method === 'thread/start' ||
          (response && method === 'thread/resume')
        ) {
          threadStartParams = params;
          return { thread: { id: 'thread-1' }, ...response?.threadPolicy };
        }
        if (method === 'turn/start') {
          turnStartParams = params;
          if (response?.earlyStart)
            notificationHandler?.({
              method: 'turn/started',
              params: { threadId: 'thread-1', turn: { id: 'turn-1' } },
            });
          if (response?.turnError) throw response.turnError;
          return { turn: { id: 'turn-1' } };
        }
        return {};
      },
    );

    return {
      get notificationHandler() {
        if (!notificationHandler) {
          throw new Error('notification handler was not registered');
        }
        return notificationHandler;
      },
      get requestHandler() {
        return requestHandler;
      },
      get threadStartParams() {
        return threadStartParams;
      },
      get turnStartParams() {
        return turnStartParams;
      },
    };
  }

  function forkResult(id: string, count = 2) {
    return {
      thread: {
        id,
        path: '/tmp/fork.jsonl',
        turns: Array.from({ length: count }, (_, index) => ({
          id: `turn-${index + 1}`,
          status: 'completed',
          items: [{ type: 'userMessage' }],
        })),
      },
    };
  }

  it('keeps live run items when history is read during hydration', async () => {
    const { service, sessionsService, historyService } = createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'thread-1',
    });
    historyService.getHistory.mockResolvedValue([
      { id: 'history-1', kind: 'user', content: 'prompt' },
    ]);
    const liveItems = [
      { id: 'live-1', kind: 'assistant', content: 'Working on it' },
    ];
    const runtimeState = (
      service as unknown as {
        ensureRuntimeState: (
          sessionId: number,
          codexSessionId: string,
        ) => { liveItems: unknown[] };
      }
    ).ensureRuntimeState(7, 'thread-1');
    runtimeState.liveItems = liveItems;

    await expect(service.getHistory(7)).resolves.toEqual([
      { id: 'history-1', kind: 'user', content: 'prompt' },
    ]);
    expect(runtimeState.liveItems).toBe(liveItems);
  });

  it('persists and emits denial feedback, including approvals with no provider tool item', async () => {
    const { service, sessionsService, interactionRows } = createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'thread-1',
    });
    const resolve = jest.fn();
    const request = {
      requestId: 'approval-1',
      toolUseId: 'command-1',
      toolName: 'Bash',
      input: { command: 'rm -rf tmp' },
      createdAt: '2026-09-30T08:00:00.000Z',
    };
    const run = {
      permissionRequests: new Map([['approval-1', { request, resolve }]]),
    };
    (service as any).ensureRuntimeState(7, 'thread-1');
    (service as any).activeRuns.set(7, run);
    const events: unknown[] = [];
    service.on('event', (event) => events.push(event));

    await service.denyPermission(
      7,
      'approval-1',
      'Keep these files.\nUse another folder.',
    );

    expect(resolve).toHaveBeenCalledWith({
      approved: false,
      message: 'Keep these files.\nUse another folder.',
    });
    expect(interactionRows[0].responseContent).toBe(
      JSON.stringify({ message: 'Keep these files.\nUse another folder.' }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'permission_resolved',
        payload: expect.objectContaining({
          interaction: expect.objectContaining({
            decision: 'denied',
            content: { message: 'Keep these files.\nUse another folder.' },
          }),
        }),
      }),
    );
    expect(await service.getHistory(7)).toEqual([
      expect.objectContaining({
        toolUseId: 'command-1',
        interaction: expect.objectContaining({
          content: { message: 'Keep these files.\nUse another folder.' },
        }),
      }),
    ]);
  });

  it('attaches a restored denial to the matching provider item without duplicating the call', async () => {
    const { service, sessionsService, historyService, interactionRows } =
      createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'thread-1',
    });
    interactionRows.push({
      toolUseId: 'command-1',
      toolName: 'Bash',
      decision: 'denied',
      responseContent: JSON.stringify({ message: 'Use another folder.' }),
      requestSnapshot: '{}',
      createdAt: '2026-09-30T08:00:00.000Z',
      resolvedAt: '2026-09-30T08:00:05.000Z',
    });
    historyService.getHistory.mockResolvedValue([
      {
        id: 'history-tool',
        kind: 'tool_use',
        toolUseId: 'call-1',
        sourceMessageId: 'command-1',
      },
    ]);
    const history = await service.getHistory(7);
    expect(history).toHaveLength(1);
    expect(history[0].interaction?.content).toEqual({
      message: 'Use another folder.',
    });
  });

  it('does not restore an orphan denial from a thread removed by rewinding', async () => {
    const { service, sessionsService, interactionRows } = createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'rewound-thread',
    });
    interactionRows.push({
      toolUseId: 'command-1',
      toolName: 'Bash',
      decision: 'denied',
      responseContent: JSON.stringify({ message: 'Use another folder.' }),
      requestSnapshot: JSON.stringify({ codexSessionId: 'old-thread' }),
      createdAt: '2026-09-30T08:00:00.000Z',
      resolvedAt: '2026-09-30T08:00:05.000Z',
    });
    expect(await service.getHistory(7)).toEqual([]);
  });

  it.each(['automatic', 'resume', 'steer'] as const)(
    'publishes queued user receipts during %s dispatch without reloading history',
    async dispatch => {
      const { service, appServer, historyService } = createService();
      const wire = wireAppServerTurn(appServer);
      const events: unknown[] = [];
      service.on('event', event => events.push(event));
      const initial = service.submitPrompt(7, 'Initial prompt');
      await new Promise<void>(resolve => setImmediate(resolve));
      await service.submitPrompt(7, 'Repeated follow-up');
      await service.submitPrompt(7, 'Repeated follow-up');
      const queued = (await service.getRuntimeState(7)).pendingPrompts;
      expect(queued).toHaveLength(2);
      let activeTurnId = 'turn-1';
      if (dispatch === 'steer') {
        await service.steerPendingPrompt(7, queued[0].id);
      } else {
        if (dispatch === 'resume') {
          appServer.request.mockImplementation(async method => method === 'thread/read'
            ? { thread: { turns: [{ id: 'turn-1', status: 'interrupted' }] } } : {});
          await service.interrupt(7);
        }
        else wire.notificationHandler({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
        });
        await initial;
        appServer.request.mockImplementation(async method => method === 'turn/start'
          ? { turn: { id: 'turn-2' } } : { thread: { id: 'thread-1' } });
        if (dispatch === 'resume') await service.resumePendingPrompts(7);
        await new Promise<void>(resolve => setImmediate(resolve));
        activeTurnId = 'turn-2';
      }
      expect(await service.getRuntimeState(7)).toMatchObject({
        pendingPrompts: [queued[1]],
        liveItems: [],
        dispatchingPrompts: [{ id: queued[0].id, prompt: 'Repeated follow-up', timestamp: expect.any(String) }],
      });
      const notify = (method: string, id: string, type: string, text: string, threadId = 'thread-1', turnId = activeTurnId) =>
        wire.notificationHandler({ method, params: {
          threadId, turnId, item: { id, type, content: [{ type: 'text', text }], text },
        } });
      // Concurrent sessions and an earlier turn cannot inject their messages.
      notify('item/completed', 'foreign', 'userMessage', 'Wrong session', 'other-thread');
      notify('item/completed', 'stale', 'userMessage', 'Wrong turn', 'thread-1', 'old-turn');
      notify(dispatch === 'steer' ? 'item/started' : 'item/completed', 'native-queued-1', 'userMessage', 'Repeated follow-up');
      notify('item/completed', 'answer', 'agentMessage', 'Working on the follow-up');
      notify('item/completed', 'native-queued-1', 'userMessage', 'Repeated follow-up');
      await new Promise<void>(resolve => setImmediate(resolve));
      const state = await service.getRuntimeState(7);
      expect(state.liveItems.map(item => item.id)).toEqual(['native-queued-1', 'answer']);
      expect(state.liveItems[0]).toMatchObject({ kind: 'user', content: 'Repeated follow-up' });
      expect(state.pendingPrompts).toEqual([queued[1]]);
      expect(state.dispatchingPrompts).toEqual([]);
      expect(events).toContainEqual(expect.objectContaining({
        type: 'message_start', payload: expect.objectContaining({
          sessionId: 7, item: expect.objectContaining({ id: 'native-queued-1', kind: 'user' }),
        }),
      }));
      expect(historyService.getHistory).not.toHaveBeenCalled();
      await service.clearPendingPrompts(7);
      wire.notificationHandler({ method: 'turn/completed', params: {
        threadId: 'thread-1', turn: { id: activeTurnId, status: 'completed' },
      } });
      await initial;
      await new Promise<void>(resolve => setImmediate(resolve));
    },
  );

  it.each(['active', 'new'] as const)('keeps async answers out of user turns when answering in an %s turn', async mode => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const initial = service.submitPrompt(7, 'Initial prompt');
    await new Promise<void>(resolve => setImmediate(resolve));
    wire.notificationHandler({ method: 'item/completed', params: {
      threadId: 'thread-1', turnId: 'turn-1', item: asyncQuestionItem,
    } });
    await new Promise<void>(resolve => setImmediate(resolve));
    const request = (await service.getRuntimeState(7)).pendingUserInputRequest!;
    const complete = () => wire.notificationHandler({ method: 'turn/completed', params: {
      threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' },
    } });
    if (mode === 'new') { complete(); await initial; }
    const answering = service.answerUserInput(7, request.requestId, 'accept', {
      'question-1': 'Complete', 'question-2': 'Keep existing APIs',
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    const text = 'Which approach?\nAnswer: Complete\n\nAny constraints?\nAnswer: Keep existing APIs';
    for (const method of ['item/started', 'item/completed']) wire.notificationHandler({ method, params: {
      threadId: 'thread-1', turnId: 'turn-1',
      item: { type: 'userMessage', id: 'native-answer', content: [{ type: 'text', text }] },
    } });
    wire.notificationHandler({ method: 'item/completed', params: {
      threadId: 'thread-1', turnId: 'turn-1',
      item: { type: 'userMessage', id: 'ordinary', content: [{ type: 'text', text: 'Answer: This is an ordinary follow-up' }] },
    } });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((await service.getRuntimeState(7)).liveItems.filter(item => item.kind === 'user').map(item => item.id)).toEqual(['ordinary']);
    complete();
    await Promise.all([initial, answering]);
    const repeated = service.submitPrompt(7, text);
    await new Promise<void>(resolve => setImmediate(resolve));
    wire.notificationHandler({ method: 'item/completed', params: {
      threadId: 'thread-1', turnId: 'turn-1',
      item: { type: 'userMessage', id: 'later-prompt', content: [{ type: 'text', text }] },
    } });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((await service.getRuntimeState(7)).liveItems.filter(item => item.kind === 'user').map(item => item.id)).toEqual(['later-prompt']);
    complete();
    await repeated;
  });

  it('steers a queued prompt into the active Codex turn', async () => {
    const { service, appServer } = createService();
    const state = (service as any).ensureRuntimeState(7);
    state.pendingPrompts = [
      {
        id: 'queued-1',
        prompt: 'Keep this queued',
        queuedAt: new Date().toISOString(),
      },
      {
        id: 'queued-2',
        prompt: sessionAgentPrompt('Use this guidance now', { sessionId: 9 }, 'message'),
        agentMessage: true,
        queuedAt: new Date().toISOString(),
      },
    ];
    (service as any).activeRuns.set(7, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      turnReadyPromise: Promise.resolve(),
      resolveTurnReady: jest.fn(),
      abortController: new AbortController(),
      interruptRequested: false,
      completionPromise: new Promise<void>(() => undefined),
      resolveCompletion: jest.fn(),
      startedAtMs: Date.now(),
      permissionRequests: new Map(),
      userInputRequests: new Map(),
    });
    const interrupt = jest.spyOn(service, 'interrupt');

    await service.steerPendingPrompt(7, 'queued-2');

    expect(appServer.request).toHaveBeenCalledWith('turn/steer', {
      threadId: 'thread-1',
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: sessionAgentPrompt('Use this guidance now', { sessionId: 9 }, 'message') }],
    });
    expect(interrupt).not.toHaveBeenCalled();
    expect(state.pendingPrompts).toEqual([
      expect.objectContaining({ id: 'queued-1' }),
    ]);
  });

  it.each([true, false])(
    'answers Codex user input with isBlocking=%s',
    async (isBlocking) => {
      const { service } = createService();
      const state = (service as any).ensureRuntimeState(7);
      (service as any).activeRuns.set(7, {
        threadId: 'thread-1',
        turnId: 'turn-1',
        turnReadyPromise: Promise.resolve(),
        resolveTurnReady: jest.fn(),
        abortController: new AbortController(),
        interruptRequested: false,
        completionPromise: new Promise<void>(() => undefined),
        resolveCompletion: jest.fn(),
        startedAtMs: Date.now(),
        permissionRequests: new Map(),
        userInputRequests: new Map(),
      });

      const response = (service as any).requestCodexToolUserInput(
        7,
        'request-1',
        {
          itemId: 'question-tool-1',
          isBlocking,
          questions: [
            {
              id: 'approach',
              header: 'Approach',
              question: 'Which approach should we use?',
              options: [{ label: 'Option A', description: 'Use A.' }],
            },
          ],
        },
      );

      expect(state.runPhase).toBe(isBlocking ? 'waiting' : 'running');

      expect(state.liveItems).toEqual([
        expect.objectContaining({
          kind: 'tool_use',
          toolUseId: 'question-tool-1',
          toolKind: 'ask_user_question',
        }),
      ]);

      await service.answerUserInput(7, 'request-1', 'accept', {
        approach: 'Option A',
      });

      await expect(response).resolves.toEqual({
        answers: { approach: { answers: ['Option A'] } },
      });
      expect(state.liveItems).toEqual([
        expect.objectContaining({ kind: 'tool_use' }),
        expect.objectContaining({
          kind: 'tool_result',
          toolUseId: 'question-tool-1',
          content: JSON.stringify({
            answers: { approach: { answers: ['Option A'] } },
          }),
        }),
      ]);
    },
  );

  const asyncQuestionItem = {
    id: 'async-question-1',
    type: 'agentMessage',
    delivery: 'async',
    text: 'Choose an approach while I inspect the code.',
    questions: [
      { title: 'Which approach?', options: ['Minimal', 'Complete'] },
      { title: 'Any constraints?' },
    ],
  };

  it('receives native async questions on the owning thread without blocking it', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const iterator = await startAppServerTurn(service, 'auto');
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7);
    state.runPhase = 'running';
    wire.notificationHandler({
      method: 'item/completed',
      params: { threadId: 'other-thread', item: asyncQuestionItem },
    });
    expect(state.pendingUserInputRequest).toBeNull();
    wire.notificationHandler({
      method: 'item/completed',
      params: { threadId: 'thread-1', item: asyncQuestionItem },
    });
    expect(state.pendingUserInputRequest).toMatchObject({
      requestId: 'codex-async-user-input:async-question-1',
      isBlocking: false,
      questions: [
        {
          id: 'question-1',
          question: 'Which approach?',
          options: [{ label: 'Minimal' }, { label: 'Complete' }],
        },
        { id: 'question-2', question: 'Any constraints?', options: [] },
      ],
    });
    // No active run was installed by this generator-only test.
    expect(state.runPhase).not.toBe('waiting');
    runtime.finishRun(7);
    expect(state.pendingUserInputRequest?.isBlocking).toBe(false);
    await iterator.return(undefined);
  });

  it('steers async answers into the active turn and restores failed submissions', async () => {
    const { service, appServer } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7);
    runtime.activeRuns.set(7, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      turnReadyPromise: Promise.resolve(),
      permissionRequests: new Map(),
      userInputRequests: new Map(),
    });
    runtime.receiveCodexAsyncUserInput(7, asyncQuestionItem);
    expect(state.runPhase).toBe('running');
    expect(state.sessionState).toBe('running');
    const requestId = state.pendingUserInputRequest.requestId;
    appServer.request.mockRejectedValueOnce(new Error('steer failed'));
    await expect(
      service.answerUserInput(7, requestId, 'accept', {
        'question-1': 'Complete',
      }),
    ).rejects.toThrow('steer failed');
    expect(state.pendingUserInputRequest.requestId).toBe(requestId);
    expect(
      state.liveItems.filter((item: any) => item.kind === 'tool_result'),
    ).toHaveLength(0);
    await service.answerUserInput(7, requestId, 'accept', {
      'question-1': 'Complete',
      'question-2': 'Keep existing APIs',
    });
    expect(appServer.request).toHaveBeenLastCalledWith('turn/steer', {
      threadId: 'thread-1',
      expectedTurnId: 'turn-1',
      input: [
        {
          type: 'text',
          text: 'Which approach?\nAnswer: Complete\n\nAny constraints?\nAnswer: Keep existing APIs',
        },
      ],
    });
    expect(state.pendingUserInputRequest).toBeNull();
    expect(state.liveItems).toEqual([
      expect.objectContaining({
        kind: 'tool_use',
        toolUseId: 'async-question-1',
        toolKind: 'ask_user_question',
      }),
      expect.objectContaining({
        kind: 'tool_result',
        toolUseId: 'async-question-1',
        content: JSON.stringify({
          answers: {
            'question-1': { answers: ['Complete'] },
            'question-2': { answers: ['Keep existing APIs'] },
          },
        }),
      }),
    ]);
  });

  it('queues multiple async questions, keeps them after completion, and accepts a late answer', async () => {
    const { service } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7);
    const submit = jest
      .spyOn(service, 'submitPrompt')
      .mockResolvedValue(undefined);
    runtime.receiveCodexAsyncUserInput(7, asyncQuestionItem);
    runtime.receiveCodexAsyncUserInput(7, asyncQuestionItem);
    runtime.receiveCodexAsyncUserInput(7, {
      ...asyncQuestionItem,
      id: 'async-question-2',
    });
    expect(state.asyncUserInputRequests.size).toBe(2);
    runtime.finishRun(7);
    await service.answerUserInput(
      7,
      state.pendingUserInputRequest.requestId,
      'decline',
    );
    expect(submit).not.toHaveBeenCalled();
    expect(state.pendingUserInputRequest.requestId).toBe(
      'codex-async-user-input:async-question-2',
    );
    await service.answerUserInput(
      7,
      state.pendingUserInputRequest.requestId,
      'accept',
      {
        'question-1': 'Minimal',
        'question-2': 'None',
      },
    );
    expect(submit).toHaveBeenCalledWith(
      7,
      'Which approach?\nAnswer: Minimal\n\nAny constraints?\nAnswer: None',
    );
    expect(state.pendingUserInputRequest).toBeNull();
  });

  it('clears resolved RPC questions without sending a stale answer', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const iterator = await startAppServerTurn(service, 'auto');
    const runtime = service as any;
    runtime.activeRuns.set(7, {
      userInputRequests: new Map(),
      permissionRequests: new Map(),
    });
    const response = (wire.requestHandler as any)({
      id: 42,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thread-1',
        itemId: 'question-tool-1',
        isBlocking: false,
        questions: [{ id: 'scope', question: 'Which scope?' }],
      },
    });
    wire.notificationHandler({
      method: 'serverRequest/resolved',
      params: { threadId: 'thread-1', requestId: 42 },
    });
    await response;
    expect(runtime.ensureRuntimeState(7).pendingUserInputRequest).toBeNull();
    expect(appServer.respondToRequest).not.toHaveBeenCalled();
    await iterator.return(undefined);
  });

  async function startAppServerTurn(
    service: CodexRuntimeService,
    selectedPermissionMode: string,
    planMode?: boolean,
  ) {
    const state = (service as any).ensureRuntimeState(7);
    state.selectedPermissionMode = selectedPermissionMode;
    if (planMode !== undefined) state.planMode = planMode;
    state.selectedModel = 'gpt-test';
    const iterator = (service as any).runTurnOnAppServer(
      7,
      state,
      '/tmp/project',
      [{ type: 'text', text: 'Plan this change' }],
      new AbortController().signal,
    ) as AsyncGenerator<unknown>;

    const first = await iterator.next();
    expect(first.value).toEqual({
      type: 'thread.started',
      thread_id: 'thread-1',
    });
    return iterator;
  }

  it('keeps the new turn running through delayed previous-turn notifications', async () => {
    const { service, appServer } = createService();
    const runtime = service as any;
    const state = runtime.ensureRuntimeState(7, 'thread-1');
    state.cachedWorktreePath = '/tmp/project';
    const wire = wireAppServerTurn(appServer);
    let starts = 0;
    let acknowledge!: (value: unknown) => void;
    const ack = new Promise((resolve) => {
      acknowledge = resolve;
    });
    const stale = () => {
      wire.notificationHandler({
        method: 'turn/started',
        params: {
          threadId: 'thread-1',
          turn: { id: 'turn-old' },
        },
      });
      wire.notificationHandler({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-old',
          itemId: 'reply',
          delta: 'stale',
        },
      });
      wire.notificationHandler({
        method: 'item/started',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-old',
          item: { id: 'old', type: 'agentMessage', text: 'old' },
        },
      });
      wire.notificationHandler({
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-old',
          item: { id: 'old', type: 'agentMessage', text: 'old' },
        },
      });
      wire.notificationHandler({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-old',
          tokenUsage: { last: { totalTokens: 190000 } },
        },
      });
      wire.notificationHandler({
        method: 'error',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-old',
          error: { message: 'old error' },
        },
      });
      wire.notificationHandler({
        method: 'turn/completed',
        params: {
          threadId: 'thread-1',
          turn: { id: 'turn-old', status: 'completed' },
        },
      });
    };
    appServer.request.mockImplementation(async (method: string) => {
      if (method === 'model/list')
        return { data: [{ id: 'gpt-test', isDefault: true }] };
      if (method === 'thread/resume') {
        if (starts) stale(); // Previous turn completes while the new run resumes.
        return {};
      }
      if (method === 'turn/start') {
        if (++starts === 1) return { turn: { id: 'turn-old' } };
        return ack;
      }
      return {};
    });
    const previous = service.submitPrompt(7, 'previous');
    await new Promise<void>((resolve) => setImmediate(resolve));
    wire.notificationHandler({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-old', status: 'completed' },
      },
    });
    await previous;

    const current = service.submitPrompt(7, 'current');
    await new Promise<void>((resolve) => setImmediate(resolve));
    stale(); // Old events and new output can also arrive before the start ack.
    wire.notificationHandler({
      method: 'turn/started',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-new' },
      },
    });
    wire.notificationHandler({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-new',
        itemId: 'reply',
        delta: 'current',
      },
    });
    expect(runtime.activeRuns.get(7).turnId).toBeNull();
    acknowledge({ turn: { id: 'turn-new' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    stale(); // A stale turn/started must never replace the acknowledged ID.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.activeRuns.get(7).turnId).toBe('turn-new');
    expect(state).toMatchObject({
      runPhase: 'running',
      canInterrupt: true,
      lastError: null,
    });
    expect(state.liveItems.map((item: any) => item.content)).toEqual([
      'current',
    ]);
    expect(state.contextUsage).toBeNull();

    wire.notificationHandler({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-new', status: 'completed' },
      },
    });
    await current;
    expect(state.runPhase).toBe('idle');
    expect(runtime.activeRuns.has(7)).toBe(false);
  });

  it('replays a complete current turn delivered before its start acknowledgement', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    appServer.request.mockImplementation(async (method: string) => {
      if (method === 'model/list')
        return { data: [{ id: 'gpt-test', isDefault: true }] };
      if (method === 'thread/start') return { thread: { id: 'thread-1' } };
      if (method === 'turn/start') {
        wire.notificationHandler({
          method: 'turn/started',
          params: {
            threadId: 'thread-1',
            turn: { id: 'turn-1' },
          },
        });
        wire.notificationHandler({
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'reply',
            delta: 'early',
          },
        });
        wire.notificationHandler({
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
            turn: { id: 'turn-1', status: 'completed' },
          },
        });
        return { turn: { id: 'turn-1' } };
      }
      return {};
    });
    const iterator = await startAppServerTurn(service, 'default');
    const events = [];
    for await (const event of iterator) events.push(event);
    expect(events).toMatchObject([
      { type: 'turn.started' },
      { type: 'item.updated', item: { text: 'early' } },
      { type: 'turn.completed' },
    ]);
  });

  it('preserves legacy notifications without turn IDs', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const iterator = await startAppServerTurn(service, 'default');
    wire.notificationHandler({
      method: 'turn/started',
      params: { threadId: 'thread-1' },
    });
    wire.notificationHandler({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        itemId: 'legacy',
        delta: 'legacy output',
      },
    });
    wire.notificationHandler({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { status: 'completed' },
      },
    });
    const events = [];
    for await (const event of iterator) events.push(event);
    expect(events).toMatchObject([
      { type: 'turn.started' },
      { type: 'item.updated', item: { text: 'legacy output' } },
      { type: 'turn.completed' },
    ]);
  });

  it.each([
    'codex app-server request "thread/resume" timed out after 60000ms',
    'Codex server temporarily unavailable',
    'database file not found',
  ])(
    'preserves the thread association and surfaces resume failure: %s',
    async (message) => {
      const { service, appServer, sessionsService } = createService();
      const runtime = service as any;
      const state = runtime.ensureRuntimeState(7, 'thread-1');
      state.cachedWorktreePath = '/tmp/project';
      wireAppServerTurn(appServer);
      appServer.request.mockRejectedValue(new Error(message));
      appServer.request.mockResolvedValueOnce({
        data: [{ id: 'gpt-test', isDefault: true }],
      });
      await service.submitPrompt(7, 'retry this thread');
      expect(state).toMatchObject({
        codexSessionId: 'thread-1',
        runPhase: 'error',
        lastError: message,
      });
      expect(appServer.request).toHaveBeenCalledTimes(2);
      expect(appServer.request).toHaveBeenCalledWith(
        'thread/resume',
        expect.objectContaining({ threadId: 'thread-1' }),
      );
      expect(sessionsService.updateCodexSessionId).not.toHaveBeenCalled();
    },
  );

  it.each([
    'thread not found: missing',
    'no rollout found for thread id missing',
  ])(
    'starts fresh only for a confirmed missing thread: %s',
    async (message) => {
      const { service, appServer, sessionsService } = createService();
      const runtime = service as any;
      const state = runtime.ensureRuntimeState(7, 'missing');
      state.cachedWorktreePath = '/tmp/project';
      const wire = wireAppServerTurn(appServer);
      appServer.request.mockImplementation(async (method: string) => {
        if (method === 'model/list')
          return { data: [{ id: 'gpt-test', isDefault: true }] };
        if (method === 'thread/resume') throw new Error(message);
        if (method === 'thread/start') return { thread: { id: 'thread-1' } };
        if (method === 'turn/start') return { turn: { id: 'turn-1' } };
        return {};
      });
      const running = service.submitPrompt(7, 'recover missing thread');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(state.codexSessionId).toBe('thread-1');
      expect(sessionsService.updateCodexSessionId).toHaveBeenCalledWith(
        7,
        'thread-1',
      );
      wire.notificationHandler({
        method: 'turn/completed',
        params: {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'completed' },
        },
      });
      await running;
    },
  );

  it('prewarms the shared app-server and caches session metadata', async () => {
    const { service, sessionsService, authService, appServer } =
      createService();

    await service.prewarmSession(7);

    expect(sessionsService.findOne).toHaveBeenCalledTimes(1);
    expect(authService.getFastStatus).toHaveBeenCalledTimes(1);
    expect(appServer.prewarm).toHaveBeenCalledTimes(1);
    expect((service as any).runtimeStates.get(7).cachedWorktreePath).toBe(
      '/tmp/project',
    );
  });

  it('restores persisted plan mode after prewarm created runtime state', async () => {
    const { service, sessionsService } = createService();
    (service as any).ensureRuntimeState(7);
    sessionsService.findOne.mockResolvedValueOnce({
      ...session,
      planMode: true,
    });

    const state = await service.getRuntimeState(7);

    expect(state.planMode).toBe(true);
  });

  it('recovers legacy plan mode from the latest Codex transcript item', async () => {
    const { service, sessionsService, historyService } = createService();
    sessionsService.findOne.mockResolvedValueOnce({
      ...session,
      codexSessionId: 'thread-1',
      planMode: null,
    });
    historyService.getHistory.mockResolvedValueOnce([
      {
        id: 'plan-1',
        kind: 'assistant',
        contentType: 'plan',
        content: '# Proposed plan',
      },
    ]);

    const state = await service.getRuntimeState(7);

    expect(state.planMode).toBe(true);
    expect(sessionsService.updatePlanMode).toHaveBeenCalledWith(7, true);
  });

  it('does not recover a legacy plan after the conversation continued', async () => {
    const { service, sessionsService, historyService } = createService();
    sessionsService.findOne.mockResolvedValueOnce({
      ...session,
      codexSessionId: 'thread-1',
      planMode: null,
    });
    historyService.getHistory.mockResolvedValueOnce([
      {
        id: 'plan-1',
        kind: 'assistant',
        contentType: 'plan',
        content: '# Old plan',
      },
      { id: 'user-2', kind: 'user', content: 'Do something else' },
    ]);

    const state = await service.getRuntimeState(7);

    expect(state.planMode).toBe(false);
    expect(sessionsService.updatePlanMode).toHaveBeenCalledWith(7, false);
  });

  it('maps Codex subscription windows to remaining plan allowance', () => {
    const { service } = createService();

    const usage = (service as any).toCodexPlanUsage({
      ordinaryUsageAllowed: true,
      rateLimits: {
        planType: 'plus',
        primary: {
          usedPercent: 73,
          windowDurationMins: 300,
          resetsAt: 1_800_000_000,
        },
        secondary: {
          usedPercent: 12,
          windowDurationMins: 10_080,
          resetsAt: 1_800_500_000,
        },
        credits: { hasCredits: true, unlimited: false, balance: '125' },
      },
    });

    expect(usage).toEqual(
      expect.objectContaining({
        provider: 'codex',
        planName: 'Plus',
        status: 'available',
        credits: { balance: '125', unlimited: false },
        windows: [
          expect.objectContaining({
            label: '5-hour limit',
            remainingPercentage: 27,
          }),
          expect.objectContaining({
            label: 'Weekly limit',
            remainingPercentage: 88,
          }),
        ],
      }),
    );
  });

  it('does not create plan usage without quota windows', () => {
    const { service } = createService();

    expect(
      (service as any).toCodexPlanUsage({ rateLimits: { planType: 'plus' } }),
    ).toBeNull();
  });

  it('does not request subscription usage for API-key authentication', async () => {
    const { service, authService, appServer } = createService();
    authService.getFastStatus.mockResolvedValue({
      installed: true,
      authenticated: true,
      authMethod: 'api_key',
      version: null,
    });

    await service.getRuntimeState(7);
    await Promise.resolve();

    expect(appServer.request).not.toHaveBeenCalledWith(
      'account/rateLimits/read',
      expect.anything(),
      expect.anything(),
    );
  });

  it('uses quota pushes across sessions and ignores an older in-flight quota read', async () => {
    const { service, appServer } = createService();
    const read = 'account/rateLimits/read';
    let reply!: (result: unknown) => void;
    appServer.request.mockImplementation(async (method) =>
      method === read ? new Promise(resolve => { reply = resolve; }) : { data: [] },
    );
    service.onModuleInit();
    try {
      await Promise.all([service.getRuntimeState(7), service.getRuntimeState(8)]);
      const receive = appServer.onNotification.mock.calls[0][0];
      const push = (usedPercent: number, limitId = 'codex') => receive({
        method: 'account/rateLimits/updated',
        params: { rateLimits: { limitId, primary: { usedPercent } } },
      });

      push(15);
      push(20);
      push(99, 'codex_other');
      reply({ rateLimits: { limitId: 'codex', primary: { usedPercent: 10 } } });
      await new Promise(setImmediate);

      for (const id of [7, 8, 9]) {
        expect((await service.getRuntimeState(id)).planUsage?.windows[0].remainingPercentage).toBe(80);
      }
      expect(appServer.request.mock.calls.filter(([method]) => method === read)).toHaveLength(1);
    } finally {
      service.onModuleDestroy();
    }
  });

  it('keeps metadata from a full quota read across sparse pushes and clears it on account changes', async () => {
    const { service, appServer } = createService();
    const read = 'account/rateLimits/read';
    appServer.request.mockImplementation(async method => method === read ? {
      rateLimits: {
        planType: 'plus',
        primary: { usedPercent: 20 },
        secondary: { usedPercent: 8 },
      },
    } : { data: [] });
    service.onModuleInit();
    try {
      await service.getRuntimeState(7);
      await new Promise(setImmediate);
      const receive = appServer.onNotification.mock.calls[0][0];
      receive({
        method: 'account/rateLimits/updated',
        params: {
          rateLimits: {
            planType: null,
            primary: { usedPercent: 22 },
            secondary: null,
          },
        },
      });
      expect((await service.getRuntimeState(7)).planUsage).toMatchObject({
        planName: 'Plus',
        windows: [{ remainingPercentage: 78 }, { remainingPercentage: 92 }],
      });
      receive({ method: 'account/updated', params: { authMode: null } });
      expect((await service.getRuntimeState(7)).planUsage).toBeNull();
      expect(appServer.request.mock.calls.filter(([method]) => method === read)).toHaveLength(1);
    } finally {
      service.onModuleDestroy();
    }
  });

  it('backs off failed quota reads while retaining the last observed usage time', async () => {
    const { service, appServer } = createService();
    const read = 'account/rateLimits/read';
    const usageResponse = { rateLimits: { primary: { usedPercent: 25 } } };
    const quotaRead = jest.fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(usageResponse)
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValue(usageResponse);
    appServer.request.mockImplementation(async method =>
      method === read ? quotaRead() : { data: [] },
    );
    const now = jest.spyOn(Date, 'now').mockReturnValue(120_000);
    const readState = async () => {
      await service.getRuntimeState(7);
      await new Promise(setImmediate);
      return (await service.getRuntimeState(7)).planUsage;
    };
    try {
      const first = await readState();
      expect(first?.windows[0].remainingPercentage).toBe(75);
      now.mockReturnValue(180_000);
      expect(await readState()).toEqual(first);
      now.mockReturnValue(240_000);
      expect(await readState()).toEqual(first);
      now.mockReturnValue(300_000);
      expect(await readState()).toEqual(first);
      expect(quotaRead).toHaveBeenCalledTimes(3);
      now.mockReturnValue(360_000);
      expect((await readState())?.updatedAt).not.toBe(first?.updatedAt);
      expect(quotaRead).toHaveBeenCalledTimes(4);
    } finally {
      now.mockRestore();
      service.onModuleDestroy();
    }
  });

  it('projects a Codex 429 retry using the attempt reported by the provider', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const work = async () => chatWork(
      { ...await service.getRuntimeState(7) },
      { stopTask: true, stopAgent: true },
    ).recent;
    const pending = service.submitPrompt(7, 'Check retry status');
    await new Promise(setImmediate);
    const params = {
      threadId: 'thread-1', turnId: 'turn-1', willRetry: true,
      error: {
        message: 'Reconnecting... 2/5',
        codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
      },
    };
    try {
      wire.notificationHandler({ method: 'error', params: { ...params, turnId: 'old-turn' } });
      expect(await work()).toEqual([]);
      wire.notificationHandler({ method: 'error', params });
      expect(await work()).toEqual([expect.objectContaining({
        kind: 'retry', title: 'Rate limited, retrying · attempt 2 of 5', detail: 'HTTP 429',
      })]);
    } finally {
      wire.notificationHandler({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
      });
      await pending;
      service.onModuleDestroy();
    }
    expect(await work()).toEqual([]);
  });

  it('coalesces concurrent prewarm calls for one session', async () => {
    const { service, sessionsService, appServer } = createService();
    let resolvePrewarm!: () => void;
    appServer.prewarm.mockReturnValue(
      new Promise<void>((resolve) => {
        resolvePrewarm = resolve;
      }),
    );

    const first = service.prewarmSession(7);
    const second = service.prewarmSession(7);
    await new Promise((resolve) => setImmediate(resolve));
    resolvePrewarm();
    await Promise.all([first, second]);

    expect(sessionsService.findOne).toHaveBeenCalledTimes(1);
    expect(appServer.prewarm).toHaveBeenCalledTimes(1);
  });

  it('uses fast auth status for the initial runtime state', async () => {
    const { service, authService } = createService();

    await service.getRuntimeState(7);

    expect(authService.getFastStatus).toHaveBeenCalledTimes(1);
    expect(authService.getStatus).not.toHaveBeenCalled();
  });

  it.each([
    {
      kind: 'assistant' as const,
      boundary: { lastTurnId: 'turn-1' },
      retained: 1,
    },
    {
      kind: 'user' as const,
      boundary: { beforeTurnId: 'turn-2' },
      retained: 1,
    },
    {
      kind: 'user' as const,
      boundary: { beforeTurnId: 'turn-1' },
      retained: 0,
    },
  ])(
    'uses native fork boundaries for $kind with $retained retained turns',
    async ({ kind, boundary, retained }) => {
      const { service, historyService, appServer } = createService();
      historyService.forkHistory.mockResolvedValueOnce({
        threadId: 'source-thread',
        ...boundary,
        draft: kind === 'user' ? 'edited prompt' : null,
        anchorExcerpt: 'anchor',
      });
      appServer.request.mockResolvedValueOnce(forkResult('source-thread', 3));
      appServer.request.mockResolvedValueOnce(
        forkResult('forked-thread', retained),
      );

      await expect(
        service.forkConversation({
          parentSessionId: 7,
          childSessionId: 8,
          anchorMessageId: 'anchor',
          anchorMessageKind: kind,
          childSessionName: 'Fork',
        }),
      ).resolves.toMatchObject({ providerSessionId: 'forked-thread' });

      expect(appServer.request.mock.calls).toEqual([
        ['thread/read', { threadId: 'source-thread', includeTurns: true }],
        [
          'thread/fork',
          expect.objectContaining({
            threadId: 'source-thread',
            ...boundary,
            config: expect.any(Object),
          }),
        ],
      ]);
      expect(historyService.waitForHistory).toHaveBeenCalledWith(
        'forked-thread',
        retained,
        '/tmp/fork.jsonl',
      );
    },
  );

  it('edits using a native fork without calling the removed rollback RPC', async () => {
    const { service, sessionsService, appServer } = createService();
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 3));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 1));

    await service.rewindConversation(7, 'codex-record:3');

    expect(appServer.request.mock.calls).toEqual([
      ['thread/read', { threadId: 'source-thread', includeTurns: true }],
      ['thread/fork', { threadId: 'source-thread', beforeTurnId: 'turn-2', config: expect.any(Object) }],
    ]);
    expect(sessionsService.replaceEditedConversation).toHaveBeenCalledWith(7, 'codex', 'source-thread', 'rewound-thread', undefined);
  });

  it.each(['user', 'assistant'] as const)(
    'uses rollout turn boundaries for a paginated %s fork',
    async (kind) => {
      const { service, historyService, appServer } = createService();
      const source = {
        ...forkResult('source-thread', 0).thread,
        historyMode: 'paginated',
      };
      historyService.getThreadTurns.mockResolvedValueOnce(
        forkResult('source-thread', 3).thread.turns,
      );
      historyService.forkHistory.mockResolvedValueOnce({
        threadId: 'source-thread',
        ...(kind === 'user'
          ? { beforeTurnId: 'turn-2' }
          : { lastTurnId: 'turn-1' }),
      });
      appServer.request.mockResolvedValueOnce({ thread: source });
      appServer.request.mockResolvedValueOnce(forkResult('forked-thread', 1));
      await expect(
        service.forkConversation({
          parentSessionId: 7,
          childSessionId: 8,
          anchorMessageId: 'anchor',
          anchorMessageKind: kind,
          childSessionName: 'Fork',
        }),
      ).resolves.toMatchObject({ providerSessionId: 'forked-thread' });
      expect(historyService.getThreadTurns).toHaveBeenCalledWith(
        'source-thread',
      );
      expect(historyService.waitForHistory).toHaveBeenCalledWith(
        'forked-thread',
        1,
        '/tmp/fork.jsonl',
      );
    },
  );

  it('rejects a native fork that loses retained turns without replacing the original', async () => {
    const { service, sessionsService, historyService, appServer } =
      createService();
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 3));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 0));

    await expect(
      service.rewindConversation(7, 'codex-record:3'),
    ).rejects.toThrow('requested fork history');

    expect(sessionsService.replaceEditedConversation).not.toHaveBeenCalled();
    expect(historyService.waitForHistory).not.toHaveBeenCalled();
  });

  it('rejects an in-progress assistant boundary before creating a fork', async () => {
    const { service, appServer } = createService();
    const source = forkResult('source-thread');
    source.thread.turns[0].status = 'inProgress';
    appServer.request.mockResolvedValueOnce(source);

    await expect(
      service.forkConversation({
        parentSessionId: 7,
        childSessionId: 8,
        anchorMessageId: 'assistant-1',
        anchorMessageKind: 'assistant',
        childSessionName: 'Fork',
      }),
    ).rejects.toThrow('still running');
    expect(appServer.request).toHaveBeenCalledTimes(1);
  });

  it('forks history while a Codex run is active', async () => {
    const { service, historyService, appServer } = createService();
    (service as any).activeRuns.set(7, {});
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 2));
    appServer.request.mockResolvedValueOnce(forkResult('forked-thread'));
    appServer.request.mockResolvedValueOnce(forkResult('forked-thread', 1));

    const result = await service.forkConversation({
      parentSessionId: 7,
      childSessionId: 8,
      anchorMessageId: 'assistant-1',
      anchorMessageKind: 'assistant',
      childSessionName: 'Fork',
    });

    expect(historyService.forkHistory).toHaveBeenCalledWith(
      '-1',
      expect.objectContaining({
        parentSessionId: 7,
        anchorMessageId: 'assistant-1',
      }),
    );
    expect(appServer.request).toHaveBeenCalledWith(
      'thread/fork',
      expect.objectContaining({
        threadId: 'source-thread',
        lastTurnId: 'turn-1',
      }),
    );
    expect(appServer.request).toHaveBeenCalledWith('thread/rollback', {
      threadId: 'forked-thread',
      numTurns: 1,
    });
    expect(historyService.waitForHistory).toHaveBeenCalledWith(
      'forked-thread',
      1,
      '/tmp/fork.jsonl',
    );
    expect(result).toEqual({
      providerSessionId: 'forked-thread',
      draft: null,
      anchorExcerpt: 'answer',
    });
  });

  it('forks before a selected Codex user turn and returns it as a draft', async () => {
    const { service, historyService, appServer } = createService();
    historyService.forkHistory.mockResolvedValueOnce({
      threadId: 'source-thread',
      beforeTurnId: 'turn-2',
      draft: 'try this instead',
      anchorExcerpt: 'try this instead',
    });
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 2));
    appServer.request.mockResolvedValueOnce(forkResult('forked-thread'));
    appServer.request.mockResolvedValueOnce(forkResult('forked-thread', 1));

    const result = await service.forkConversation({
      parentSessionId: 7,
      childSessionId: 8,
      anchorMessageId: 'user-2',
      anchorMessageKind: 'user',
      childSessionName: 'Fork',
    });

    expect(appServer.request).toHaveBeenCalledWith(
      'thread/fork',
      expect.objectContaining({
        threadId: 'source-thread',
        beforeTurnId: 'turn-2',
      }),
    );
    expect(appServer.request).toHaveBeenCalledWith('thread/rollback', {
      threadId: 'forked-thread',
      numTurns: 1,
    });
    expect(result).toEqual({
      providerSessionId: 'forked-thread',
      draft: 'try this instead',
      anchorExcerpt: 'try this instead',
    });
  });

  it('rewinds a Codex user message into a new persisted thread', async () => {
    const { service, sessionsService, historyService, appServer } =
      createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      codexSessionId: 'source-thread',
    });
    historyService.waitForHistory.mockResolvedValue([
      { id: 'user-1', kind: 'user', content: 'first' },
    ]);
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 3));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 3));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 1));

    const result = await service.rewindConversation(7, 'codex-record:3');

    expect(historyService.rewindHistory).toHaveBeenCalledWith(
      'source-thread',
      'codex-record:3',
    );
    expect(appServer.request).toHaveBeenCalledWith(
      'thread/fork',
      expect.objectContaining({
        threadId: 'source-thread',
        beforeTurnId: 'turn-2',
      }),
    );
    expect(appServer.request).toHaveBeenCalledWith('thread/rollback', {
      threadId: 'rewound-thread',
      numTurns: 2,
    });
    expect(sessionsService.replaceEditedConversation).toHaveBeenCalledWith(7, 'codex', 'source-thread', 'rewound-thread', undefined);
    expect(historyService.waitForHistory).toHaveBeenCalledWith(
      'rewound-thread',
      1,
      '/tmp/fork.jsonl',
    );
    expect(result).toEqual([{ id: 'user-1', kind: 'user', content: 'first' }]);
  });

  it('keeps the original thread when the rewound rollout is not ready', async () => {
    const { service, sessionsService, historyService, appServer } =
      createService();
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 2));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread'));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 1));
    historyService.waitForHistory.mockRejectedValueOnce(
      new Error('History not ready'),
    );
    await expect(
      service.rewindConversation(7, 'codex-record:3'),
    ).rejects.toThrow('History not ready');
    expect(sessionsService.replaceEditedConversation).not.toHaveBeenCalled();
  });

  it('rejects a missing fork boundary without replacing the original thread', async () => {
    const { service, sessionsService, appServer } = createService();
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 1));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 1));
    await expect(
      service.rewindConversation(7, 'codex-record:3'),
    ).rejects.toThrow('selected Codex turn');
    expect(sessionsService.replaceEditedConversation).not.toHaveBeenCalled();
    expect(appServer.request).toHaveBeenCalledTimes(1);
  });

  it('rejects an incorrect rollback without publishing empty history', async () => {
    const { service, sessionsService, historyService, appServer } =
      createService();
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 2));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread'));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 0));
    await expect(
      service.rewindConversation(7, 'codex-record:3'),
    ).rejects.toThrow('requested fork history');
    expect(sessionsService.replaceEditedConversation).not.toHaveBeenCalled();
    expect(historyService.waitForHistory).not.toHaveBeenCalled();
  });

  it('allows an empty rewind only when editing the first turn', async () => {
    const { service, historyService, appServer } = createService();
    historyService.rewindHistory.mockResolvedValueOnce({
      threadId: 'source-thread',
      beforeTurnId: 'turn-1',
    });
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 2));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread'));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 0));
    await expect(
      service.rewindConversation(7, 'codex-record:3'),
    ).resolves.toEqual([]);
    expect(historyService.waitForHistory).toHaveBeenCalledWith(
      'rewound-thread',
      0,
      '/tmp/fork.jsonl',
    );
  });

  it('authenticates an already-loaded history fork as the child session', async () => {
    const { service, appServer, mcpAgentTokens } = createService();
    mcpAgentTokens.ensureToken.mockResolvedValueOnce('evx_child_identity');
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 1));
    appServer.request.mockResolvedValueOnce(forkResult('child-thread', 1));
    await service.forkConversation({
      parentSessionId: 7,
      childSessionId: 8,
      anchorMessageId: 'assistant-1',
      anchorMessageKind: 'assistant',
      childSessionName: 'Fork',
    });
    expect(mcpAgentTokens.ensureToken).toHaveBeenCalledWith(8);
    expect(appServer.request).toHaveBeenCalledWith(
      'thread/fork',
      expect.objectContaining({
        config: {
          'mcp_servers.elevenex': expect.objectContaining({
            http_headers: { Authorization: 'Bearer evx_child_identity' },
          }),
        },
      }),
    );
  });

  it('does not rollback when forking at the latest assistant turn', async () => {
    const { service, appServer } = createService();
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 1));
    appServer.request.mockResolvedValueOnce(forkResult('forked-thread', 1));
    await service.forkConversation({
      parentSessionId: 7,
      childSessionId: 8,
      anchorMessageId: 'assistant-1',
      anchorMessageKind: 'assistant',
      childSessionName: 'Fork',
    });
    expect(appServer.request).toHaveBeenCalledTimes(2);
  });

  it('rejects Codex rewinds while a run is active', async () => {
    const { service, historyService } = createService();
    (service as any).activeRuns.set(7, {});

    await expect(
      service.rewindConversation(7, 'codex-record:3'),
    ).rejects.toThrow('Cannot edit a message while Codex is actively running.');
    expect(historyService.rewindHistory).not.toHaveBeenCalled();
  });

  it('prevents overlapping edits and prompts while a rewind is awaiting persistence', async () => {
    const { service, historyService, appServer } = createService();
    appServer.request.mockResolvedValueOnce(forkResult('source-thread', 2));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread'));
    appServer.request.mockResolvedValueOnce(forkResult('rewound-thread', 1));
    let finish!: (history: unknown[]) => void;
    historyService.waitForHistory.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const editing = service.rewindConversation(7, 'codex-record:3');
    await new Promise((resolve) => setImmediate(resolve));
    await expect(
      service.rewindConversation(7, 'codex-record:3'),
    ).rejects.toThrow('edit is already in progress');
    await expect(service.submitPrompt(7, 'follow-up')).rejects.toThrow(
      'edit is already in progress',
    );
    finish([]);
    await editing;
    expect((service as any).rewindingSessions.size).toBe(0);
  });

  it('discovers models at module startup before any catalog read or prompt', async () => {
    const { service, appServer } = createService();
    const turn = wireAppServerTurn(appServer);
    service.onModuleInit();
    try {
      await new Promise(setImmediate);
      expect(appServer.request.mock.calls.filter(([method]) => method === 'model/list')).toHaveLength(1);
      expect((await service.getRuntimeState(7)).availableModels).toEqual([
        expect.objectContaining({ id: 'gpt-test' }),
      ]);
      await service.submitPrompt(7, 'hello', undefined, undefined, { waitForCompletion: false });
      await new Promise(setImmediate);
      expect(turn.turnStartParams).toEqual(expect.objectContaining({
        collaborationMode: expect.objectContaining({ settings: expect.objectContaining({ model: 'gpt-test' }) }),
      }));
      turn.notificationHandler({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
      await new Promise(setImmediate);
    } finally {
      service.onModuleDestroy();
    }
  });

  it('waits for startup discovery when a prompt arrives before the catalog', async () => {
    const { service, appServer } = createService();
    const turn = wireAppServerTurn(appServer);
    let discovered!: (value: unknown) => void;
    appServer.request.mockReturnValueOnce(new Promise(resolve => { discovered = resolve; }));
    service.onModuleInit();
    try {
      await service.submitPrompt(7, 'hello', undefined, undefined, { waitForCompletion: false });
      await new Promise(setImmediate);
      expect(turn.turnStartParams).toBeNull();
      discovered({ data: [{ id: 'account-model', isDefault: true }] });
      await new Promise(setImmediate);
      expect(turn.turnStartParams).toEqual(expect.objectContaining({
        collaborationMode: expect.objectContaining({ settings: expect.objectContaining({ model: 'account-model' }) }),
      }));
      expect(appServer.request.mock.calls.filter(([method]) => method === 'model/list')).toHaveLength(1);
      turn.notificationHandler({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
      await new Promise(setImmediate);
    } finally {
      service.onModuleDestroy();
    }
  });

  it('retries in the background and lets a foreground read bypass the backoff', async () => {
    jest.useFakeTimers();
    const { service, appServer } = createService();
    appServer.request.mockRejectedValue(new Error('Codex not installed'));
    try {
      service.onModuleInit();
      await service.getModelCatalog();
      expect(appServer.request).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(3_001);
      // Opening the picker checks sooner than the background's 15 seconds.
      await service.getModelCatalog();
      expect(appServer.request).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(appServer.request).toHaveBeenCalledTimes(3);
      service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(600_000);
      expect(appServer.request).toHaveBeenCalledTimes(3);
    } finally {
      service.onModuleDestroy();
      jest.useRealTimers();
    }
  });

  it('lets a new prompt rediscover Codex during background failure backoff', async () => {
    const { service, appServer } = createService();
    const turn = wireAppServerTurn(appServer);
    const now = jest.spyOn(Date, 'now').mockReturnValue(100_000);
    appServer.request.mockRejectedValueOnce(new Error('CLI temporarily unavailable'));
    service.onModuleInit();
    try {
      await new Promise(setImmediate);
      now.mockReturnValue(103_001);
      await service.submitPrompt(7, 'hello', undefined, undefined, { waitForCompletion: false });
      await new Promise(setImmediate);
      expect(appServer.request.mock.calls.filter(([method]) => method === 'model/list')).toHaveLength(2);
      expect(turn.turnStartParams).not.toBeNull();
      turn.notificationHandler({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
      await new Promise(setImmediate);
    } finally {
      now.mockRestore();
      service.onModuleDestroy();
    }
  });

  it('does not send a saved default without any discovered Codex models', async () => {
    const { service, appServer } = createService({ model: 'saved-model', reasoningEffort: null });
    appServer.request.mockRejectedValue(new Error('Codex not installed'));
    await service.submitPrompt(7, 'hello');
    expect(appServer.request.mock.calls.some((call: unknown[]) => call[0] === 'turn/start')).toBe(false);
  });

  it('never advertises guessed models when Codex cannot be discovered', async () => {
    const { service, appServer } = createService();
    appServer.request.mockRejectedValue(new Error('spawn codex ENOENT'));
    const catalog = await service.getModelCatalog();
    expect(catalog.models).toEqual([]);
    expect(catalog.providerDefaultModelId).toBeNull();
    expect(catalog.unavailableReason).toContain('installed and signed in');
    const state = await service.getRuntimeState(7);
    expect(state.selectedModel).toBeNull();
    expect(state.availableModels).toEqual([]);
    await service.submitPrompt(7, 'hello');
    expect(
      appServer.request.mock.calls.some(
        (call: unknown[]) => call[0] === 'turn/start',
      ),
    ).toBe(false);
    expect((await service.getRuntimeState(7)).lastError).toContain(
      'installed and signed in',
    );
  });

  it('coalesces failed discovery and retries after three seconds', async () => {
    const { service, appServer } = createService();
    const now = jest.spyOn(Date, 'now').mockReturnValue(100_000);
    try {
      appServer.request.mockRejectedValueOnce(new Error('not installed'));
      await Promise.all([service.getModelCatalog(), service.getModelCatalog()]);
      expect(appServer.request).toHaveBeenCalledTimes(1);
      now.mockReturnValue(102_999);
      await service.getModelCatalog();
      expect(appServer.request).toHaveBeenCalledTimes(1);
      now.mockReturnValue(103_001);
      appServer.request.mockResolvedValueOnce({
        data: [{ id: 'account-model', isDefault: true }],
      });
      const catalog = await service.getModelCatalog();
      expect(catalog.providerDefaultModelId).toBe('account-model');
      expect(catalog.unavailableReason).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it('replaces an implicit default on forced discovery and preserves a user pin', async () => {
    const { service, appServer } = createService();
    appServer.request.mockResolvedValueOnce({
      data: [{ id: 'old', isDefault: true }],
    });
    await service.getModelCatalog();
    await service.getRuntimeState(7);
    await service.getRuntimeState(8);
    await service.setSelectedModel(8, 'old');
    const probe = jest
      .spyOn(CodexAppServerClient.prototype, 'request')
      .mockResolvedValue({ data: [{ id: 'current', isDefault: true }] });
    try {
      await service.getModelCatalog(true);
      expect((await service.getRuntimeState(7)).selectedModel).toBe('current');
      const pinned = await service.getRuntimeState(8);
      expect(pinned.selectedModel).toBe('old');
      expect(
        pinned.availableModels.find((model) => model.id === 'old')?.description,
      ).toContain('not offering');
    } finally {
      probe.mockRestore();
    }
  });

  it('lists models through the shared app-server client', async () => {
    const { service, appServer } = createService();
    appServer.request.mockResolvedValueOnce({
      data: [{ id: 'gpt-test', displayName: 'GPT Test' }],
    });

    const models = await (service as any).fetchCodexAppServerModels();

    expect(appServer.request).toHaveBeenCalledWith(
      'model/list',
      { limit: 100, includeHidden: false },
      8000,
    );
    expect(models).toEqual([{ id: 'gpt-test', displayName: 'GPT Test' }]);
  });

  it('waits for Codex to report the current account model catalog', async () => {
    const { service, appServer } = createService();
    appServer.request.mockResolvedValueOnce({
      data: [
        {
          id: 'gpt-current',
          displayName: 'GPT Current',
          isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'Quick' },
            { reasoningEffort: 'custom-middle', description: 'Custom' },
            { reasoningEffort: 'xhigh', description: 'Extra high' },
            { reasoningEffort: 'ultra', description: 'Deep' },
          ],
        },
      ],
    });

    const catalog = await service.getModelCatalog();

    expect(appServer.request).toHaveBeenCalledWith(
      'model/list',
      { limit: 100, includeHidden: false },
      8000,
    );
    expect(catalog.models).toEqual([
      expect.objectContaining({
        id: 'gpt-current',
        displayName: 'GPT Current',
        reasoningEfforts: ['low', 'custom-middle', 'xhigh', 'ultra'],
        supportsEffort: true,
        isProviderDefault: true,
      }),
    ]);
    expect(catalog.providerDefaultModelId).toBe('gpt-current');
    expect(catalog.reasoningEfforts).toEqual(['low', 'xhigh', 'ultra', 'custom-middle']);
  });

  it('refreshes immediately while an older discovery is slow and discards its late response', async () => {
    const { service, appServer } = createService();
    let finish!: (result: unknown) => void;
    appServer.request.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const older = service.getModelCatalog();
    const probe = jest
      .spyOn(CodexAppServerClient.prototype, 'request')
      .mockResolvedValue({ data: [{ id: 'current-model', isDefault: true }] });
    try {
      const refreshed = await service.getModelCatalog(true);
      expect(refreshed.models.map((model) => model.id)).toEqual([
        'current-model',
      ]);
      finish({ data: [{ id: 'stale-model', isDefault: true }] });
      await older;
      expect(
        (await service.getModelCatalog()).models.map((model) => model.id),
      ).toEqual(['current-model']);
    } finally {
      probe.mockRestore();
    }
  });

  it('probes the updated CLI even with a fresh cache and defers replacement of the shared server', async () => {
    const { service, appServer } = createService();
    appServer.request.mockResolvedValueOnce({ data: [{ id: 'old-model' }] });
    await service.getModelCatalog();
    const probe = jest.spyOn(CodexAppServerClient.prototype, 'request')
      .mockResolvedValue({ data: [{ id: 'new-model', displayName: 'New model' }] });
    const close = jest.spyOn(CodexAppServerClient.prototype, 'onModuleDestroy');
    try {
      const [first, second] = await Promise.all([
        service.getModelCatalog(true), service.getModelCatalog(true),
      ]);
      expect(first.models[0].id).toBe('new-model');
      expect(second.models[0].id).toBe('new-model');
      expect(probe).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(appServer.request).toHaveBeenCalledTimes(1);
      expect(appServer.restartIfBinaryChanged).toHaveBeenCalledTimes(1);
    } finally {
      probe.mockRestore();
      close.mockRestore();
    }
  });

  it('starts new sessions with the default preset fast mode after discovery', async () => {
    const { service, appServer } = createService({
      model: 'gpt-5.5',
      reasoningEffort: 'low',
      fastMode: true,
    });
    appServer.request.mockResolvedValueOnce({
      data: [
        {
          id: 'gpt-5.5',
          additionalSpeedTiers: ['fast'],
          supportedReasoningEfforts: ['low'],
        },
      ],
    });
    await service.getModelCatalog();
    const state = (service as any).ensureRuntimeState(7, null);
    expect(state.selectedModel).toBe('gpt-5.5');
    expect(state.reasoningEffort).toBe('low');
    expect(state.fastMode).toBe(true);
  });

  it('restores saved lead settings and updates them when changing to a model with different capabilities', async () => {
    const { service, appServer, sessionsService } = createService();
    const lead = {
      ...session, workspaceRole: 'lead_checkout',
      agentSelection: { provider: 'codex', model: 'lead-model', reasoningEffort: 'high', fastMode: true },
    };
    sessionsService.findOne.mockResolvedValue(lead);
    appServer.request.mockResolvedValueOnce({ data: [
      { id: 'lead-model', supportedReasoningEfforts: ['high'], additionalSpeedTiers: ['fast'] },
      { id: 'mini-model', supportedReasoningEfforts: ['low'] },
    ] });
    await service.getModelCatalog();
    expect(await service.getRuntimeState(7, { initialize: false })).toMatchObject({
      selectedModel: 'lead-model', reasoningEffort: 'high', fastMode: true,
    });
    expect(await service.setSelectedModel(7, 'mini-model')).toMatchObject({
      selectedModel: 'mini-model', reasoningEffort: 'low', fastMode: false,
    });
    expect(sessionsService.updateSessionAgentSelection).toHaveBeenCalledWith(
      7, 'codex', { model: 'mini-model', reasoningEffort: 'low', fastMode: false },
    );
    service.onModuleDestroy();
  });

  it('applies preset Fast after cold discovery without overriding a user change', async () => {
    const { service, appServer } = createService({
      model: 'account-model',
      reasoningEffort: null,
      fastMode: true,
    });
    await service.getRuntimeState(7);
    await service.getRuntimeState(8);
    await service.setFastMode(8, false);
    const probe = jest
      .spyOn(CodexAppServerClient.prototype, 'request')
      .mockResolvedValue({
        data: [
          {
            id: 'account-model',
            isDefault: true,
            additionalSpeedTiers: ['fast'],
          },
        ],
      });
    try {
      await service.getModelCatalog(true);
      expect((await service.getRuntimeState(7)).fastMode).toBe(true);
      expect((await service.getRuntimeState(8)).fastMode).toBe(false);
    } finally {
      probe.mockRestore();
    }
  });

  it('does not enable preset fast mode for a model without support', () => {
    const { service } = createService({
      model: 'unknown-model',
      reasoningEffort: null,
      fastMode: true,
    });
    expect((service as any).ensureRuntimeState(7, null).fastMode).toBe(false);
  });

  it('uses a reported model when Codex does not flag a default', async () => {
    const { service, appServer } = createService();
    appServer.request.mockResolvedValueOnce({
      data: [
        { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex' },
        { id: 'gpt-5.5', displayName: 'GPT-5.5' },
      ],
    });

    await (service as any).refreshModelCatalog();

    const state = await service.getRuntimeState(7);
    expect(state.selectedModel).toBe('gpt-5.3-codex');
  });

  it('honors an explicit remote Codex default model flag', async () => {
    const { service, appServer } = createService();
    appServer.request.mockResolvedValueOnce({
      data: [
        { id: 'gpt-5.5', displayName: 'GPT-5.5' },
        { id: 'gpt-test', displayName: 'GPT Test', isDefault: true },
      ],
    });

    await (service as any).refreshModelCatalog();

    const state = await service.getRuntimeState(7);
    expect(state.selectedModel).toBe('gpt-test');
  });

  it('preserves Codex parsed command actions on command execution tool calls', () => {
    const { service } = createService();
    const commandActions = [
      {
        type: 'read',
        command: "sed -n '12,20p' Cargo.toml",
        name: 'Cargo.toml',
        path: '/tmp/project/Cargo.toml',
      },
    ];

    const item = (service as any).toToolUseItem(
      {
        id: 'cmd-1',
        type: 'command_execution',
        command: "sed -n '12,20p' Cargo.toml",
        command_actions: commandActions,
        status: 'in_progress',
      },
      '2026-05-15T12:00:00.000Z',
    );

    expect(item).toMatchObject({
      toolKind: 'read',
      toolDisplayName: 'Read',
    });
    expect(item.toolInput).toMatchObject({
      command: "sed -n '12,20p' Cargo.toml",
      file_path: '/tmp/project/Cargo.toml',
      commandActions,
    });
    expect(item.providerToolInput).toEqual({
      command: "sed -n '12,20p' Cargo.toml",
      commandActions,
    });
  });

  it.each([true, false])(
    'sets the Codex service tier when starting a thread with fast mode %s',
    async (enabled) => {
      const { service, appServer } = createService();
      const wire = wireAppServerTurn(appServer);
      await service.setFastMode(7, enabled);

      const iterator = await startAppServerTurn(service, 'default');
      const serviceTier = enabled ? 'fast' : null;

      expect(appServer.request).toHaveBeenCalledWith(
        'thread/start',
        expect.objectContaining({ serviceTier }),
      );
      const threadParams = appServer.request.mock.calls.find(
        ([method]) => method === 'thread/start',
      )?.[1];
      expect(threadParams).not.toHaveProperty('speedTier');
      expect(wire.turnStartParams).toMatchObject({ serviceTier });

      await iterator.return(undefined);
    },
  );

  it('publishes native context usage during the first run, without double counting subsets', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const iterator = await startAppServerTurn(service, 'default');
    const states: any[] = [];
    service.on('event', (event: any) => {
      if (event.type === 'run_state') states.push(event.payload);
    });
    const notify = (
      threadId: string,
      totalTokens: number,
      modelContextWindow: number | null = 200_000,
    ) =>
      wire.notificationHandler({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          tokenUsage: {
            last: {
              inputTokens: 90_000,
              cachedInputTokens: 80_000,
              outputTokens: 10_000,
              reasoningOutputTokens: 8_000,
              totalTokens,
            },
            total: { totalTokens: 9_000_000 },
            modelContextWindow,
          },
        },
      });
    notify('other-thread', 100_000);
    expect(states).toHaveLength(0);
    notify('thread-1', 100_000);
    expect(states.at(-1).contextUsage).toMatchObject({
      totalTokens: 100_000,
      maxTokens: 200_000,
      percentage: 47,
      inputTokens: 90_000,
      outputTokens: 10_000,
      cacheReadInputTokens: 80_000,
    });
    // Compaction can reduce the latest count; cumulative billing totals are irrelevant.
    notify('thread-1', 20_000);
    expect(states.at(-1).contextUsage.percentage).toBe(4);
    wire.notificationHandler({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { status: 'completed' } },
    });
    const completed = await iterator.next();
    (service as any).handleCodexEvent(
      7,
      (service as any).ensureRuntimeState(7),
      completed.value,
      '/tmp/project',
    );
    expect(states.at(-1).contextUsage.percentage).toBe(4);
    notify('thread-1', 180_000);
    expect(states.at(-1).contextUsage.percentage).toBe(4);
    await iterator.next();
  });

  it.each([
    [10_000, 200_000, 0],
    [100_000, 200_000, 47],
    [13_000, 212_000, 0],
    [200_000, 200_000, 100],
    [210_000, 200_000, 100],
    [1_000, 10_000, 100],
  ])(
    'matches Codex native occupancy for %s tokens in %s capacity',
    (totalTokens, window, percentage) => {
      const { service } = createService();
      expect(
        (service as any).toContextUsage(
          'custom-model',
          {
            input_tokens: totalTokens,
            output_tokens: 0,
            cached_input_tokens: 0,
            reasoning_output_tokens: 0,
          },
          window,
          totalTokens,
        ).percentage,
      ).toBe(percentage);
    },
  );

  it('does not guess a context limit for unknown or configured Codex models', () => {
    const { service } = createService();
    expect(
      (service as any).toContextUsage(
        'custom-model',
        {
          input_tokens: 10_000,
          output_tokens: 1_000,
          cached_input_tokens: 8_000,
          reasoning_output_tokens: 500,
        },
        null,
      ),
    ).toBeNull();
  });

  it('applies fast mode changes on each turn of an already-loaded thread', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);

    for (const [enabled, threadMethod] of [
      [false, 'thread/start'],
      [true, 'thread/resume'],
      [false, 'thread/resume'],
    ] as const) {
      await service.setFastMode(7, enabled);
      const iterator = await startAppServerTurn(service, 'default');
      const serviceTier = enabled ? 'fast' : null;

      expect(appServer.request).toHaveBeenLastCalledWith(
        'turn/start',
        expect.objectContaining({ threadId: 'thread-1', serviceTier }),
      );
      expect(appServer.request).toHaveBeenCalledWith(
        threadMethod,
        expect.objectContaining({ serviceTier }),
      );

      wire.notificationHandler({
        method: 'turn/completed',
        params: { threadId: 'thread-1', turn: { status: 'completed' } },
      });
      await iterator.next();
      await expect(iterator.next()).resolves.toMatchObject({ done: true });
      (service as any).ensureRuntimeState(7, 'thread-1');
    }

    expect(
      appServer.request.mock.calls.filter(
        ([method]) => method === 'thread/start',
      ),
    ).toHaveLength(1);
  });

  const coordinatorProfile = 'elevenex-coordinator-' + session.id;
  const restrictedThread = {
    activePermissionProfile: { id: coordinatorProfile, extends: null },
    sandbox: { type: 'readOnly', networkAccess: false },
    approvalPolicy: 'never',
    runtimeWorkspaceRoots: [],
  };

  function coordinatorService(resume = false) {
    const refresh = () => Promise.resolve('parallel' as const);
    const { service, appServer, sessionsService } = createService(
      undefined,
      undefined,
      { refresh } as OrchestratorCheckout,
    );
    Object.assign(sessionsService, {
      findOne: () =>
        Promise.resolve({
          ...session,
          workspaceRole: 'lead_checkout',
          codexSessionId: resume ? 'thread-1' : '-1',
        }),
    });
    return { service, appServer };
  }

  it.each([false, true])(
    'confines the Codex coordinator on thread and turn startup (resume=%s)',
    async (resume) => {
      const { service, appServer } = coordinatorService(resume);
      const wire = wireAppServerTurn(appServer, {
        threadPolicy: restrictedThread,
      });
      const accepted: string[] = [];
      const running = service.submitPrompt(
        session.id,
        'Start this request',
        undefined,
        undefined,
        {
          beforeDispatch: () => accepted.push('dispatch'),
          onAccepted: () => accepted.push('accepted'),
        },
      );
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(accepted).toEqual(['dispatch', 'accepted']);
        expect(appServer.request).toHaveBeenCalledWith(
          resume ? 'thread/resume' : 'thread/start',
          wire.threadStartParams,
        );
        expect(wire.threadStartParams).toMatchObject({
          permissions: coordinatorProfile,
          runtimeWorkspaceRoots: [],
          ...(!resume && { environments: [], selectedCapabilityRoots: [] }),
          config: {
            project_doc_max_bytes: 0,
            default_permissions: coordinatorProfile,
            ['permissions.' + coordinatorProfile]: {
              filesystem: { ':root': 'deny' },
              network: { enabled: false },
            },
            'features.shell_tool': false,
            'features.multi_agent': false,
            'mcp_servers.external.enabled': false,
            'mcp_servers.elevenex': {
              enabled_tools: parallelToolNames,
            },
          },
        });
        expect(wire.threadStartParams).not.toHaveProperty('sandbox');
        expect(wire.turnStartParams).toMatchObject({
          permissions: coordinatorProfile,
          runtimeWorkspaceRoots: [],
          environments: [],
          approvalPolicy: 'never',
        });
        expect(wire.turnStartParams).not.toHaveProperty('sandboxPolicy');
      } finally {
        wire.notificationHandler({
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
            turn: { id: 'turn-1', status: 'completed' },
          },
        });
        await running;
        service.onModuleDestroy();
      }
    },
  );

  it.each([false, true])(
    'refuses to dispatch when Codex ignores the named profile (resume=%s)',
    async (resume) => {
      const { service, appServer } = coordinatorService(resume);
      const wire = wireAppServerTurn(appServer, {
        threadPolicy: { ...restrictedThread, activePermissionProfile: null },
      });
      const events: string[] = [];
      try {
        await service.submitPrompt(
          session.id,
          'Never send',
          undefined,
          undefined,
          {
            beforeDispatch: () => events.push('dispatch'),
            onAccepted: () => events.push('accepted'),
          },
        );
        expect(events).toEqual([]);
        expect(wire.turnStartParams).toBeNull();
        expect(appServer.request).not.toHaveBeenCalledWith(
          resume ? 'thread/start' : 'thread/resume',
          expect.anything(),
        );
      } finally {
        service.onModuleDestroy();
      }
    },
  );

  it.each([
    {
      label: 'an explicit 0.177.3 refusal',
      error: new CodexAppServerResponseError(
        'Invalid request: readOnly.access is no longer supported; use permissionProfile for restricted reads',
        -32600,
      ),
      rejected: true,
    },
    {
      label: 'invalid parameters',
      error: new CodexAppServerResponseError('Invalid params', -32602),
      rejected: true,
    },
    {
      label: 'an ambiguous internal error',
      error: new CodexAppServerResponseError('Internal error', -32603),
      rejected: false,
    },
    {
      label: 'a lost reply',
      error: new Error('turn/start timed out'),
      rejected: false,
    },
    {
      label: 'a conflicting start notification',
      error: new CodexAppServerResponseError('Invalid request', -32600),
      earlyStart: true,
      rejected: false,
    },
  ])(
    'classifies $label only at turn/start',
    async ({ error, rejected, earlyStart }) => {
      const { service, appServer } = coordinatorService();
      wireAppServerTurn(appServer, {
        threadPolicy: restrictedThread,
        turnError: error,
        earlyStart,
      });
      const events: string[] = [];
      try {
        await service.submitPrompt(
          session.id,
          'Check this message',
          undefined,
          undefined,
          {
            beforeDispatch: () => events.push('dispatch'),
            onDispatchRejected: () => events.push('rejected'),
            onAccepted: () => events.push('accepted'),
          },
        );
        expect(events).toEqual(
          rejected ? ['dispatch', 'rejected'] : ['dispatch'],
        );
      } finally {
        service.onModuleDestroy();
      }
    },
  );

  it('uses full native access and the delegation prompt for a lead turn', async () => {
    const refresh = jest.fn(async () => undefined);
    const { service, appServer, sessionsService } = createService(
      undefined,
      undefined,
      { refresh } as unknown as OrchestratorCheckout,
    );
    sessionsService.findOne.mockResolvedValue({
      ...session,
      workspaceRole: 'lead_checkout',
    } as never);
    const wire = wireAppServerTurn(appServer);
    const iterator = await startAppServerTurn(
      service,
      'default',
      true,
    );
    try {
      expect(refresh).toHaveBeenCalledWith(7, expect.any(AbortSignal));
      expect(appServer.request).toHaveBeenCalledWith(
        'thread/start',
        expect.objectContaining({
          sandbox: 'danger-full-access',
          approvalPolicy: 'never',
          developerInstructions: expect.stringContaining('including inspection, one-line fixes'),
        }),
      );
      expect(wire.turnStartParams).toMatchObject({
        sandboxPolicy: { type: 'dangerFullAccess' },
        approvalPolicy: 'never',
      });
      expect(wire.turnStartParams?.collaborationMode?.mode).not.toBe('plan');
    } finally {
      await iterator.return(undefined);
    }
  });

  it('uses native Codex collaboration mode for plan turns without injecting a prompt', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);

    const iterator = await startAppServerTurn(service, 'default', true);

    expect(appServer.request).toHaveBeenCalledWith(
      'thread/start',
      expect.objectContaining({
        sandbox: 'read-only',
        approvalPolicy: 'never',
      }),
    );

    expect(wire.turnStartParams).toEqual({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Plan this change' }],
      cwd: '/tmp/project',
      sandboxPolicy: { type: 'readOnly' },
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      serviceTier: null,
      collaborationMode: {
        mode: 'plan',
        settings: {
          model: 'gpt-test',
          reasoning_effort: null,
          developer_instructions: SESSION_TOOL_INSTRUCTIONS,
        },
      },
    });
    expect(JSON.stringify(wire.turnStartParams)).not.toContain(
      'You are in plan mode',
    );

    wire.notificationHandler({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { status: 'completed' } },
    });
    await iterator.next();
    await iterator.next();
  });

  it('passes the socket-mode MCP endpoint to Codex threads', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      ELEVENEX_DESKTOP_SOCKET: '/private/backend.sock',
      ELEVENEX_MCP_URL: 'http://127.0.0.1:43210/api/mcp',
    });
    const { service, appServer } = createService();
    wireAppServerTurn(appServer);
    try {
      const iterator = await startAppServerTurn(service, 'default');
      expect(appServer.request).toHaveBeenCalledWith(
        'thread/start',
        expect.objectContaining({
          config: {
            'mcp_servers.elevenex': expect.objectContaining({
              url: 'http://127.0.0.1:43210/api/mcp',
              http_headers: { Authorization: 'Bearer evx_codex_test' },
            }),
          },
        }),
      );
      await iterator.return(undefined);
    } finally {
      environment.restore();
    }
  });

  it('selects native Codex default mode for implementation turns', async () => {
    const { service, appServer, mcpAgentTokens } = createService();
    const wire = wireAppServerTurn(appServer);

    const iterator = await startAppServerTurn(service, 'default');

    expect(appServer.request).toHaveBeenCalledWith(
      'thread/start',
      expect.objectContaining({
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
      }),
    );
    expect(mcpAgentTokens.ensureToken).toHaveBeenCalledWith(7);
    const threadStartParams = appServer.request.mock.calls.find(
      ([method]) => method === 'thread/start',
    )?.[1];
    expect(threadStartParams).toMatchObject({
      developerInstructions: SESSION_TOOL_INSTRUCTIONS,
      config: {
        'mcp_servers.elevenex': {
          http_headers: { Authorization: 'Bearer evx_codex_test' },
        },
      },
    });
    expect(wire.turnStartParams).toEqual({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Plan this change' }],
      cwd: '/tmp/project',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: ['/tmp/project'],
      },
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      serviceTier: null,
      collaborationMode: {
        mode: 'default',
        settings: {
          model: 'gpt-test',
          reasoning_effort: null,
          developer_instructions: SESSION_TOOL_INSTRUCTIONS,
        },
      },
    });

    wire.notificationHandler({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { status: 'completed' } },
    });
    await iterator.next();
    await iterator.next();
  });

  it('lets Codex write artefacts through native tools while keeping the checkout as cwd', async () => {
    const directory = '/tmp/elevenex-data/artefacts/1/1/42';
    const resolveDirectory = jest.spyOn(artefactTarget, 'resolveNativeArtefactDirectory').mockResolvedValue(directory);
    try {
      const { service, appServer, sessionsService } = createService();
      sessionsService.findOne.mockResolvedValue({ ...session, workspaceId: 42 });
      const wire = wireAppServerTurn(appServer);
      const turn = await startAppServerTurn(service, 'default');
      try {
        expect(wire.turnStartParams).toMatchObject({
          cwd: session.worktreePath,
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: [session.worktreePath, directory] },
          collaborationMode: { settings: { developer_instructions: expect.stringContaining(directory) } },
        });
      } finally {
        await turn.return(undefined);
      }

      const planWire = wireAppServerTurn(appServer);
      const plan = await startAppServerTurn(service, 'default', true);
      try {
        expect(planWire.turnStartParams).toMatchObject({ sandboxPolicy: { type: 'readOnly' } });
        expect(resolveDirectory).toHaveBeenCalledTimes(1);
      } finally {
        await plan.return(undefined);
      }
    } finally {
      resolveDirectory.mockRestore();
    }
  });

  it('gives Codex missions the full Elevenex toolset and current autonomy instructions', async () => {
    const { service, appServer, sessionsService } = createService();
    sessionsService.findOne.mockResolvedValue({
      ...session,
      surface: 'agent',
      activeAgentProvider: 'codex',
      agentAutonomyMode: 'review',
    } as never);
    const wire = wireAppServerTurn(appServer);
    const iterator = await startAppServerTurn(service, 'default');
    const threadParams = (
      appServer.request.mock.calls.find(
        ([method]) => method === 'thread/start',
      ) as any
    )[1];
    expect(threadParams.developerInstructions).toContain('Review destructive');
    expect(threadParams.config['mcp_servers.elevenex']).toMatchObject({
      http_headers: { Authorization: 'Bearer evx_codex_test' },
      tool_timeout_sec: 660,
    });
    expect(
      threadParams.config['mcp_servers.elevenex'].enabled_tools,
    ).toBeUndefined();
    expect(Object.keys(threadParams.config)).toEqual(['mcp_servers.elevenex']);
    expect(
      (wire.turnStartParams as any).collaborationMode.settings
        .developer_instructions,
    ).toContain('Review destructive');
    await iterator.return(undefined);
  });

  it('maps Codex auto mode to workspace-write with automatic approval review', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);

    const iterator = await startAppServerTurn(service, 'auto');

    expect(appServer.request).toHaveBeenCalledWith(
      'thread/start',
      expect.objectContaining({
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
      }),
    );
    expect(wire.turnStartParams).toEqual({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Plan this change' }],
      cwd: '/tmp/project',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: ['/tmp/project'],
      },
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      serviceTier: null,
      collaborationMode: {
        mode: 'default',
        settings: {
          model: 'gpt-test',
          reasoning_effort: null,
          developer_instructions: SESSION_TOOL_INSTRUCTIONS,
        },
      },
    });

    wire.notificationHandler({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { status: 'completed' } },
    });
    await iterator.next();
    await iterator.next();
  });

  it.each([
    ['default', 'workspaceWrite', 'on-request', 'user'],
    ['auto', 'workspaceWrite', 'on-request', 'auto_review'],
    ['acceptEdits', 'workspaceWrite', 'never', 'user'],
    ['bypassPermissions', 'dangerFullAccess', 'never', 'user'],
  ])(
    'restores %s permissions on the same loaded thread after leaving plan mode',
    async (mode, sandboxType, approvalPolicy, approvalsReviewer) => {
      const { service, appServer } = createService();
      const wire = wireAppServerTurn(appServer);
      const planIterator = await startAppServerTurn(service, mode, true);
      const completeTurn = async (iterator: AsyncGenerator<unknown>) => {
        wire.notificationHandler({
          method: 'turn/completed',
          params: { threadId: 'thread-1', turn: { status: 'completed' } },
        });
        await iterator.next();
        await expect(iterator.next()).resolves.toMatchObject({ done: true });
      };
      await completeTurn(planIterator);
      // The runtime stores the thread id when consuming thread.started.
      (service as any).ensureRuntimeState(7, 'thread-1');

      await service.setPlanMode(7, false);
      const implementationIterator = await startAppServerTurn(service, mode);

      expect(appServer.request).toHaveBeenCalledWith(
        'thread/resume',
        expect.objectContaining({ threadId: 'thread-1' }),
      );
      // A resume of an already-loaded thread can ignore configuration
      // overrides. The permissions must therefore be set on turn/start too.
      expect(wire.turnStartParams).toMatchObject({
        threadId: 'thread-1',
        cwd: '/tmp/project',
        sandboxPolicy: {
          type: sandboxType,
          ...(sandboxType === 'workspaceWrite'
            ? { writableRoots: ['/tmp/project'] }
            : {}),
        },
        approvalPolicy,
        approvalsReviewer,
        collaborationMode: { mode: 'default' },
      });
      await completeTurn(implementationIterator);

      await service.setPlanMode(7, true);
      const nextPlanIterator = await startAppServerTurn(service, mode);
      expect(wire.turnStartParams).toMatchObject({
        threadId: 'thread-1',
        sandboxPolicy: { type: 'readOnly' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        collaborationMode: { mode: 'plan' },
      });
      await completeTurn(nextPlanIterator);
      expect(
        appServer.request.mock.calls.filter(
          ([method]) => method === 'thread/start',
        ),
      ).toHaveLength(1);
    },
  );

  it('normalizes legacy Codex plan permission mode into separate plan mode', async () => {
    const { service, sessionsService } = createService();

    const state = await service.setPermissionMode(7, 'plan');

    expect(state.permissionMode).toBe('auto');
    expect(state.planMode).toBe(true);
    expect(sessionsService.updatePlanMode).toHaveBeenCalledWith(7, true);
  });

  it('persists explicit Codex plan mode changes', async () => {
    const { service, sessionsService } = createService();

    const state = await service.setPlanMode(7, true);

    expect(state.planMode).toBe(true);
    expect(sessionsService.updatePlanMode).toHaveBeenCalledWith(7, true);
  });

  it('normalizes streamed Codex plan deltas and completed plan items', async () => {
    const { service, appServer } = createService();
    const wire = wireAppServerTurn(appServer);
    const iterator = await startAppServerTurn(service, 'default', true);

    wire.notificationHandler({
      method: 'item/plan/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'turn-1-plan',
        delta: '# Draft plan\n',
      },
    });
    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        type: 'item.updated',
        item: {
          id: 'turn-1-plan',
          type: 'plan',
          text: '# Draft plan\n',
        },
      },
    });

    wire.notificationHandler({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        item: {
          id: 'turn-1-plan',
          type: 'plan',
          text: '# Final plan\n',
        },
      },
    });
    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        type: 'item.completed',
        item: {
          id: 'turn-1-plan',
          type: 'plan',
          text: '# Final plan\n',
        },
      },
    });

    wire.notificationHandler({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { status: 'completed' } },
    });
    await iterator.next();
    await iterator.next();
  });
});
