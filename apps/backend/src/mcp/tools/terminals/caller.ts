import { normalizeAutonomyMode } from '../../../elevenex-agent/meta-agent-prompt.js';
import type { TerminalPermission } from '../../../user-terminal/agent/agent-terminal-run.js';
import { ToolError, type ToolContext } from '../../tool-registry/tool.types.js';

export async function terminalCaller(ctx: ToolContext, task?: number) {
  const sessionId = ctx.agentSessionId;
  if (!sessionId)
    throw new ToolError({
      code: 'terminal_scope',
      message: 'A shared terminal requires an authenticated Elevenex session.',
    });
  const { sessions, agentRuntime } = ctx.services;
  const session = await sessions.findOne(sessionId);
  const mission = session.surface === 'agent';
  const taskId = task ?? (mission ? undefined : session.workspaceId);
  if (
    !taskId ||
    session.status === 'archived' ||
    (!mission && taskId !== session.workspaceId)
  )
    throw new ToolError({
      code: 'terminal_scope',
      message:
        'Choose a terminal in the active task of the calling conversation.',
    });
  const policy = async (): Promise<TerminalPermission> => {
    const fresh = await sessions.findOne(sessionId);
    if (
      fresh.status === 'archived' ||
      fresh.surface !== session.surface ||
      (!mission && fresh.workspaceId !== taskId)
    )
      throw new ToolError({
        code: 'terminal_scope',
        message: 'The conversation or its task assignment changed.',
      });
    if (!mission) await sessions.assertSessionWorkspaceLinked(sessionId);
    const autonomy = mission
      ? normalizeAutonomyMode(fresh.agentAutonomyMode)
      : undefined;
    const native =
      agentRuntime
        .getProvider(fresh.activeAgentProvider)
        .nativeAppLaunchPolicy?.(sessionId) ?? 'request';
    return {
      mode:
        fresh.planMode || autonomy === 'plan' || native === 'plan'
          ? 'plan'
          : mission && autonomy !== 'full'
            ? 'request'
            : native,
      identity: JSON.stringify([
        fresh.activeAgentProvider,
        fresh.surface,
        autonomy,
      ]),
    };
  };
  return { actor: { taskId, sessionId }, policy };
}
