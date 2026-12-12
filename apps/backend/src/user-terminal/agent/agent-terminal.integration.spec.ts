import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServerFactory } from '../../mcp/transport/mcp-server.factory.js';
import { ToolRegistryService } from '../../mcp/tool-registry/tool-registry.service.js';
import { DeltaCursorStore } from '../../mcp/tool-registry/delta-cursor.store.js';
import { DeepLinkBuilder } from '../../mcp/deep-link/deep-link.builder.js';
import { AgentHumanChannelService } from '../../mcp/human-channel/human-channel.js';
import { McpConnectionRegistryService } from '../../mcp/connection/mcp-connection-registry.service.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb } from '../../database/testing/create-test-db.js';
import * as schema from '../../database/schema/index.js';
import { NavigationEventsService } from '../../navigation/navigation-events.service.js';
import { DesktopTerminalService } from '../desktop-terminal.service.js';
import { UserPtyManager } from '../user-pty-manager.service.js';
import { UserTerminalService } from '../user-terminal.service.js';
import { TerminalJournal } from './terminal-journal.js';
import { AgentTerminalService } from './agent-terminal.service.js';
import type { TerminalPermission } from './agent-terminal-run.js';

describe('agent and desktop share a task PTY', () => {
  const signal = new AbortController().signal;
  const read = { waitMs: 0, maxChars: 8000 };
  const full = async (): Promise<TerminalPermission> => ({
    mode: 'launch',
    identity: 'test',
  });
  let db: ReturnType<typeof createTestDb>, ptys: UserPtyManager, root: string;
  let agent: AgentTerminalService,
    desktop: DesktopTerminalService,
    journal: TerminalJournal,
    nav: NavigationEventsService;
  let actor: { taskId: number; sessionId: number };
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'shared-terminal-'));
    db = createTestDb();
    const project = db.db
      .insert(schema.projects)
      .values({ name: 'Test' })
      .returning()
      .get();
    const repo = db.db
      .insert(schema.repos)
      .values({ projectId: project.id, path: root, name: 'Repo' })
      .returning()
      .get();
    const task = db.db
      .insert(schema.workspaces)
      .values({ repoId: repo.id, name: 'Task', path: root })
      .returning()
      .get();
    const session = db.db
      .insert(schema.sessions)
      .values({
        repoId: repo.id,
        branchName: 'main',
        worktreePath: root,
        workspaceId: task.id,
      })
      .returning()
      .get();
    actor = { taskId: task.id, sessionId: session.id };
    ptys = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);
    nav = new NavigationEventsService();
    journal = new TerminalJournal(db.db);
    agent = new AgentTerminalService(db.db, journal, ptys, nav);
    desktop = new DesktopTerminalService(
      db.db,
      new UserTerminalService(db.db, ptys),
      ptys,
      agent,
    );
  });
  afterEach(async () => {
    await agent?.onModuleDestroy();
    await desktop?.onModuleDestroy();
    ptys?.onModuleDestroy();
    nav?.onModuleDestroy();
    db?.sqlite.close();
    await rm(root, { recursive: true, force: true });
  });

  it('preserves interrupted checkout ownership through engine restart and never replays launch receipts', async () => {
    const first = journal.reserve(
      actor,
      'interrupted',
      'hash',
      root,
      process.execPath,
      'old',
    );
    await journal.authorizeSpawn(first.receipt.runId);
    journal.finish(first.receipt.runId, 'running', null);
    journal.onModuleInit();
    expect(agent.list(actor).terminals[0]).toMatchObject({
      terminal: first.receipt.runId,
      state: 'outcome_unknown',
    });
    await expect(agent.closeTask(actor.taskId)).rejects.toThrow(
      'remains reserved',
    );
    db.db
      .update(schema.terminalReceipts)
      .set({ executionBoot: 'a previous OS boot' })
      .run();
    await expect(agent.closeTask(actor.taskId)).resolves.toBeUndefined();
    expect(journal.byRequest(actor, 'interrupted')?.state).toBe(
      'outcome_unknown',
    );
  });

  it('executes through the real MCP client and opens the same process in the desktop task', async () => {
    let surface = 'session';
    let autonomy = 'review';
    let mode: TerminalPermission['mode'] | undefined;
    const registry = new ToolRegistryService(
      {
        terminals: agent,
        sessions: {
          findOne: async () => ({
            id: actor.sessionId,
            workspaceId: actor.taskId,
            surface,
            agentAutonomyMode: autonomy,
            activeAgentProvider: 'codex',
          }),
          assertSessionWorkspaceLinked: async () => {},
        },
        agentRuntime: {
          getProvider: () => ({ nativeAppLaunchPolicy: () => mode }),
        },
      } as never,
      new DeltaCursorStore(),
      new DeepLinkBuilder(),
      new AgentHumanChannelService(),
      { resolveSessionId: async () => actor.sessionId } as never,
      new McpConnectionRegistryService(),
      nav,
    );
    const server = new McpServerFactory(registry).create();
    const client = new Client({ name: 'terminal-test', version: '1' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const request = {
        requestId: 'sdk',
        argv: [process.execPath, '-e', "console.log('from-mcp')"],
      };
      const run = (args = request) =>
        client.callTool({ name: 'run_terminal', arguments: args });
      expect(await run()).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'terminal_permissions' } },
      });
      surface = 'agent';
      mode = 'launch';
      const missionRequest = { ...request, taskId: actor.taskId };
      expect(await run(missionRequest)).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'terminal_permissions' } },
      });
      autonomy = 'plan';
      expect(await run(missionRequest)).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'terminal_permissions' } },
      });
      expect(agent.list(actor).terminals).toEqual([]);
      expect((await desktop.list(actor.taskId, true)).terminals).toEqual([]);
      expect(nav.terminalOpensSince(0)).toEqual([]);

      surface = 'session';
      const wrongTask = await client.callTool({
        name: 'run_terminal',
        arguments: {
          requestId: 'other',
          taskId: actor.taskId + 1,
          command: 'echo incorrect',
        },
      });
      expect(wrongTask.isError).toBe(true);
      const response = await run();
      const [tab] = (await desktop.list(actor.taskId, true)).terminals;
      expect(response.structuredContent).toMatchObject({
        data: {
          terminal: tab.generation,
          state: 'exited',
          exitCode: 0,
          output: expect.stringContaining('from-mcp'),
        },
      });
      expect(
        (await desktop.read(actor.taskId, tab.id, tab.generation, 0, true))
          .data,
      ).toContain('from-mcp');
      expect(await run()).toMatchObject({
        structuredContent: {
          data: { terminal: tab.generation, state: 'exited' },
        },
      });

      surface = 'agent';
      autonomy = 'full';
      const shell = await client.callTool({
        name: 'run_terminal',
        arguments: {
          taskId: actor.taskId,
          requestId: 'shell',
          mode: 'shell',
          yieldMs: 0,
        },
      });
      const terminal = agent.list(actor, 'shell').terminals[0]?.terminal;
      expect(terminal).toBeDefined();
      expect(shell.structuredContent).toMatchObject({
        data: { terminal, state: 'running', control: 'agent' },
      });
      expect(
        await client.callTool({
          name: 'write_terminal',
          arguments: {
            taskId: actor.taskId,
            terminal,
            requestId: 'exit-shell',
            text: 'exit 3',
            submit: true,
          },
        }),
      ).not.toHaveProperty('isError', true);
      expect(
        await client.callTool({
          name: 'read_terminal',
          arguments: {
            taskId: actor.taskId,
            terminal,
            waitFor: 'exit',
            waitMs: 6000,
          },
        }),
      ).toMatchObject({
        structuredContent: { data: { state: 'exited', exitCode: 3 } },
      });
    } finally {
      await client.close();
      await server.close();
    }
  }, 20000);

  it('returns actual native exit and output, scopes reads, and reconciles retries after disposal', async () => {
    const spec = {
      requestId: 'fail',
      argv: [
        process.execPath,
        '-e',
        "console.log('failure evidence');process.exitCode=7",
      ],
    };
    const result = await agent.launch(
      actor,
      spec,
      full,
      true,
      { ...read, waitMs: 6000, waitFor: 'exit' },
      signal,
    );
    expect(result).toMatchObject({
      state: 'exited',
      exitCode: 7,
      output: expect.stringContaining('failure evidence'),
    });
    const list = await desktop.list(actor.taskId, true);
    expect(list.terminals).toHaveLength(1);
    expect(list.terminals[0]).toMatchObject({
      generation: result.terminal,
      agent: { runId: result.terminal, state: 'exited' },
    });
    expect((await desktop.list(actor.taskId)).terminals).toHaveLength(0);
    expect(nav.terminalOpensSince(0)).toEqual([
      expect.objectContaining({ runId: result.terminal }),
    ]);
    await expect(
      agent.read({ ...actor, sessionId: 9 }, result.terminal, read, signal),
    ).rejects.toThrow();
    await expect(
      agent.launch(
        actor,
        { ...spec, title: 'changed' },
        full,
        false,
        read,
        signal,
      ),
    ).rejects.toThrow('different launch');
    await agent.stop(actor, result.terminal, true);
    expect(
      await agent.launch(actor, spec, full, false, read, signal),
    ).toMatchObject({
      terminal: result.terminal,
      state: 'exited',
      outputExpired: true,
    });
    expect(agent.list(actor).terminals).toHaveLength(1);
  }, 20000);

  it('stops a foreground job and its console child', async () => {
    const childScript = 'setInterval(()=>{},1000)';
    const program =
      "const c=require('node:child_process').spawn(process.execPath,['-e'," +
      JSON.stringify(childScript) +
      "],{stdio:'inherit'}); console.log('CHILD='+c.pid);setInterval(()=>{},1000)";
    const run = await agent.launch(
      actor,
      { requestId: 'tree', argv: [process.execPath, '-e', program] },
      full,
      false,
      { ...read, waitMs: 2000 },
      signal,
    );
    const page = await agent.read(
      actor,
      run.terminal,
      { ...read, waitMs: 4000 },
      signal,
    );
    if (!('output' in page)) throw new Error('Missing process output');
    const child = Number(/CHILD=(\d+)/.exec(page.output)?.[1]);
    expect(child).toBeGreaterThan(0);
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      await agent.stop(actor, run.terminal, false);
      const deadline = Date.now() + 5000;
      while (alive() && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(alive()).toBe(false);
    } finally {
      if (alive()) process.kill(child);
    }
  }, 20000);

  it('shares an existing human terminal only by explicit grant and immediately revokes the handle', async () => {
    const terminal = await desktop.create(actor.taskId, {
      protocol: 1,
      profile: {
        executable: process.execPath,
        args: ['-i'],
        env: {},
        login: false,
      },
    });
    expect(agent.list(actor).terminals).toEqual([]);
    const command = (type: string, sessionId?: number) =>
      desktop.command(
        actor.taskId,
        terminal.id,
        {
          type,
          generation: terminal.generation,
          ...(sessionId ? { sessionId } : {}),
        },
        true,
      );
    await command('share-read', actor.sessionId);
    const [handle] = agent.list(actor).terminals;
    expect(handle).toMatchObject({ shared: true, control: 'command' });
    await expect(
      agent.write(actor, handle.terminal, 'one', 'x', read, signal),
    ).rejects.toThrow('interactive terminal permission');
    await command('share-input', actor.sessionId);
    const [writable] = agent.list(actor).terminals;
    expect(writable.terminal).not.toBe(handle.terminal);
    await expect(
      agent.read(actor, handle.terminal, read, signal),
    ).rejects.toThrow();
    await expect(agent.stop(actor, writable.terminal, false)).rejects.toThrow(
      'belongs to the person',
    );
    await command('unshare');
    await expect(
      agent.read(actor, writable.terminal, read, signal),
    ).rejects.toThrow();
    expect(ptys.isAlive(terminal.id)).toBe(true);
    await desktop.close(actor.taskId, terminal.id, true);
  }, 20000);

  it('starts directly, answers a prompt once, and fences private human input', async () => {
    let mode: TerminalPermission['mode'] = 'launch';
    const policy = async (): Promise<TerminalPermission> => ({
      mode,
      identity: 'test',
    });
    const program =
      "const rl=require('node:readline').createInterface({input:process.stdin,output:process.stdout}); process.stdout.write('ANSWER> ');rl.on('line',s=>console.log('answer='+s))";
    const run = await agent.launch(
      actor,
      { requestId: 'prompt', argv: [process.execPath, '-e', program] },
      policy,
      false,
      read,
      signal,
    );
    expect(run).toMatchObject({ state: 'running', control: 'agent' });
    const [tab] = (await desktop.list(actor.taskId, true)).terminals;
    expect(tab.alive).toBe(true);
    const action = (type: string, data?: string) =>
      desktop.command(
        actor.taskId,
        tab.id,
        { type, generation: run.terminal, ...(data ? { data } : {}) },
        true,
      );
    await expect(action('approve-interactive')).rejects.toThrow(
      'Invalid terminal operation',
    );
    async function untilText(text: string) {
      const deadline = Date.now() + 7000;
      let cursor = 0,
        output = '';
      while (Date.now() < deadline) {
        const page = await agent.read(
          actor,
          run.terminal,
          { ...read, cursor, waitMs: 1000 },
          signal,
        );
        if ('output' in page) {
          output += page.output;
          cursor = page.nextCursor;
        }
        if (output.includes(text)) return output;
      }
      throw new Error(
        'Missing terminal output: ' + text + ' in ' + JSON.stringify(output),
      );
    }
    await untilText('ANSWER>');
    await expect(action('input', 'unowned\r')).rejects.toThrow('Take control');
    await Promise.all([
      agent.write(actor, run.terminal, 'one', 'yes\r', read, signal),
      agent.write(actor, run.terminal, 'one', 'yes\r', read, signal),
    ]);
    expect((await untilText('answer=yes')).match(/answer=yes/g)).toHaveLength(
      1,
    );
    expect(
      await agent.read(
        actor,
        run.terminal,
        { ...read, view: 'screen' },
        signal,
      ),
    ).toMatchObject({ output: expect.stringContaining('answer=yes') });
    await Promise.all([
      agent.write(actor, run.terminal, 'first', 'first\r', read, signal),
      agent.write(actor, run.terminal, 'second', 'second\r', read, signal),
    ]);
    const ordered = await untilText('answer=second');
    expect(ordered.indexOf('answer=first')).toBeGreaterThanOrEqual(0);
    expect(ordered.indexOf('answer=first')).toBeLessThan(
      ordered.indexOf('answer=second'),
    );
    const waiting = expect(
      agent.read(
        actor,
        run.terminal,
        { ...read, waitMs: 2000, waitFor: 'exit' },
        signal,
      ),
    ).rejects.toThrow('person took control');
    await action('take-control');
    await waiting;
    await action('input', 'private\r');
    await expect(
      agent.write(actor, run.terminal, 'two', 'no\r', read, signal),
    ).rejects.toThrow('person took control');
    await expect(agent.read(actor, run.terminal, read, signal)).rejects.toThrow(
      'person took control',
    );
    mode = 'request';
    await action('hand-back');
    await expect(
      agent.write(actor, run.terminal, 'two', 'no\r', read, signal),
    ).rejects.toThrow('interactive terminal permission');
    const page = await agent.read(actor, run.terminal, read, signal);
    expect(page).toMatchObject({ output: '' });
    await agent.stop(actor, run.terminal, false);
    expect(ptys.isAlive(tab.id)).toBe(false);
  }, 25000);
});
