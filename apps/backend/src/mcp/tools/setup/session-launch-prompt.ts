import { ToolError, type ToolContext } from '../../tool-registry/tool.types.js';
import { DELEGATED_ASSIGNMENT_CONTEXT } from '../../../sessions/session-agent-message.js';
import { attachSessionMentions } from '../drive/session-prompt-context.js';
import {
  assertCanDelegatePrompt,
  assertSessionNotCancelling,
  sessionMessage,
  startSessionForPrompt,
  submitSessionPrompt,
} from '../drive/session-prompt-delivery.js';

type LaunchStatus =
  | 'not_started'
  | 'acceptance_pending'
  | 'accepted'
  | 'failed'
  | 'running'
  | 'queued';

export async function launchSessionPrompt(
  session: { id: number; status: string; activeAgentProvider: string; delegatedBySessionId?: number | null },
  prompt: string,
  ctx: ToolContext,
  role?: string,
  mentionSessionIds: readonly number[] = [],
): Promise<LaunchStatus> {
  const { sessions, agentRuntime } = ctx.services;
  assertSessionNotCancelling(sessions, session.id, ctx.agentSessionId);
  const receipt = () => sessions.getSessionLaunchDelivery(session.id);
  const existing = receipt();
  if (existing !== 'ready')
    return existing === 'accepted' || existing === 'failed'
      ? existing
      : 'acceptance_pending';

  if (ctx.agentSessionId !== null)
    assertCanDelegatePrompt(await sessions.findOne(ctx.agentSessionId));
  const promptWithContext = await attachSessionMentions(prompt, mentionSessionIds, ctx, session.id);
  const runtime = agentRuntime.getProvider(session.activeAgentProvider);
  await sessions.assertSessionWorkspaceLinked(session.id);
  ctx.signal.throwIfAborted();

  // An interrupted backend may have reached the harness. Only a delivery
  // still marked ready can be claimed or resumed by a repeated call.
  if (!sessions.claimSessionLaunch(session.id)) {
    const current = receipt();
    return current === 'ready'
      ? 'not_started'
      : current === 'accepted' || current === 'failed'
        ? current
        : 'acceptance_pending';
  }
  let dispatched = false;
  try {
    await startSessionForPrompt(sessions, session);
    ctx.signal.throwIfAborted();
    const assignment = role && role !== 'general'
      ? `Act as the ${role} subagent for this assignment.\n\n${promptWithContext}`
      : promptWithContext;
    const delegated = ctx.agentSessionId !== null && session.delegatedBySessionId === ctx.agentSessionId;
    const brief = delegated
      ? `${DELEGATED_ASSIGNMENT_CONTEXT}\n\n${assignment}`
      : assignment;
    const message = await sessionMessage(brief, ctx, delegated,
      delegated ? sessions.delegationHandoffs?.outbox.launchMessageId(session.id) : undefined);
    ctx.signal.throwIfAborted();
    assertSessionNotCancelling(sessions, session.id, ctx.agentSessionId);
    dispatched = true;
    const disposition = await submitSessionPrompt(
      runtime,
      session.id,
      message,
      {
        signal: ctx.signal,
        titlePrompt: prompt,
        ...(ctx.agentSessionId !== null && !delegated ? { agentMessage: true } : {}),
        queue: true,
        recordDelivery: (delivery) =>
          sessions.recordSessionLaunchDelivery(session.id, delivery),
      },
    );
    return disposition === 'queued'
      ? 'queued'
      : disposition
        ? 'running'
        : 'acceptance_pending';
  } catch (error) {
    if (!dispatched)
      sessions.recordSessionLaunchDelivery(
        session.id,
        ctx.signal.aborted && !sessions.delegationHandoffs?.cancellingSession(session.id)
          ? 'ready'
          : 'failed',
      );
    ctx.signal.throwIfAborted();
    throw new ToolError({
      code: 'session_launch_failed',
      message: error instanceof Error ? error.message : String(error),
      details: {
        sessionId: session.id,
        deepLink: ctx.deepLink.session(session.id),
      },
      remediation:
        'Inspect the created session before sending another prompt. Repeating this requestId will only return its receipt.',
    });
  }
}
