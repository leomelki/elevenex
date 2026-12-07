import { orchestratorToolNames } from '../../codex-runtime/codex-orchestrator-policy.js';
import {
  orchestratorAuthority,
  orchestratorCatalog,
} from '../tool-registry/orchestrator-authority.js';
import type {
  ToolContext,
  ToolDefinition,
} from '../tool-registry/tool.types.js';
const tool = (name: string) => ({ name, mutates: true }) as ToolDefinition;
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
