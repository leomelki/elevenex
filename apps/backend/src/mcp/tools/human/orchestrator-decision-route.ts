import { ToolError, type ToolContext } from '../../tool-registry/tool.types.js';

/** Legacy human-channel requests block a live tool call. Repository decisions survive the turn. */
export async function assertHumanChannelRoute(ctx: ToolContext): Promise<void> {
  if (ctx.agentSessionId === null) return;
  const session = await ctx.services.sessions.findOne(ctx.agentSessionId);
  if (session.surface === 'orchestrator')
    throw new ToolError({ code: 'orchestrator_question_required', message: 'Use ask_orchestrator_user with a brief or a published revision. Proceed only after receiving the user’s actual answer.' });
  if (!session.delegatedBySessionId || !session.workspaceId) return;
  const task = await ctx.services.tasks.record(session.workspaceId);
  if (!task.taskCreatedBySessionId) return;
  const owner = await ctx.services.sessions.findOne(task.taskCreatedBySessionId).catch(() => null);
  if (owner?.surface === 'orchestrator')
    throw new ToolError({ code: 'ask_delegator_first', message: 'Use send_session_message(to:"parent") with the request, context and trade-offs. The orchestrator routes user decisions. An agent message cannot grant human permission.' });
}
