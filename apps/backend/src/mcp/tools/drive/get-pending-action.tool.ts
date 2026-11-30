import { z } from 'zod';
import { defineTool } from '../../tool-registry/tool.types.js';
import { resolveSessionProvider } from './provider.util.js';
import type {
  ClaudePermissionRequest,
  ClaudeUserInputRequest,
} from '../../../claude-runtime/claude-runtime.types.js';

/**
 * The fields of the concrete runtime state we read. The base
 * AgentRuntimeStatePayload is intentionally minimal; the live claude runtime
 * returns the richer ClaudeRuntimeStatePayload, so we narrow defensively.
 */
type PendingState = {
  sessionState?: string | null;
  pendingPermissionRequest?: ClaudePermissionRequest | null;
  pendingUserInputRequest?: ClaudeUserInputRequest | null;
};

/**
 * get_pending_action — peek at whether a session is blocked waiting on a human
 * decision (permission prompt or user-input request). ⚡instant. Pairs with
 * resolve_action to unblock it.
 */
export const getPendingActionTool = defineTool({
  name: 'get_pending_action',
  title: 'Get pending action',
  costClass: 'instant',
  annotations: { readOnlyHint: true },
  description:
    'Check if a session is blocked on a pending permission or user-input request and return it compacted (requestId, tool, summary), else null. ⚡instant. Unblock it with resolve_action.',
  inputShape: {
    sessionId: z
      .number()
      .int()
      .positive()
      .describe('Session to inspect for a pending permission/input request.'),
  },
  handler: async (args, ctx) => {
    const { provider } = await resolveSessionProvider(ctx, args.sessionId);
    const runtime = ctx.services.agentRuntime.getProvider(provider);
    const state = (await runtime.getRuntimeState(args.sessionId)) as PendingState;

    const sessionState = state.sessionState ?? null;
    const perm = state.pendingPermissionRequest ?? null;
    const input = state.pendingUserInputRequest ?? null;

    if (perm) {
      const isQuestion = perm.toolKind === 'ask_user_question';
      const questions = isQuestion
        ? (perm.input as { questions?: unknown } | undefined)?.questions ?? null
        : null;

      return {
        data: {
          pending: {
            kind: isQuestion ? ('ask_user_question' as const) : ('permission' as const),
            requestId: perm.requestId,
            toolName: perm.toolName,
            title: perm.title ?? perm.toolDisplayName ?? perm.toolName,
            description: perm.description ?? perm.decisionReason ?? null,
            ...(questions ? { questions } : {}),
          },
          state: sessionState,
        },
        deepLink: ctx.deepLink.session(args.sessionId),
        nextStep: isQuestion
          ? "The agent is asking a question with options; get the human's answer and call resolve_action with decision 'approve' and an 'answers' map (question -> chosen option label), or 'deny' to decline."
          : "resolve_action with decision 'approve' or 'deny'.",
      };
    }

    if (input) {
      return {
        data: {
          pending: {
            kind: 'user_input' as const,
            requestId: input.requestId,
            toolName: input.serverName,
            title: input.title ?? input.displayName ?? input.serverName,
            description: input.description ?? input.message ?? null,
            ...(input.questions?.length ? { questions: input.questions.slice(0, 20).map(q => ({
              id: (q.id ?? q.question).slice(0, 1000), question: q.question.slice(0, 1000),
              options: q.options.slice(0, 16).map(option => option.label.slice(0, 160)), multiSelect: !!q.multiSelect,
            })) } : {}),
          },
          state: sessionState,
        },
        deepLink: ctx.deepLink.session(args.sessionId),
        nextStep:
          input.questions?.length ? 'For an assigned worker, use answer_worker_question with the pending ID and answers keyed by question ID. Route user decisions through the orchestrator.' : 'Open the worker to respond to this provider request.',
      };
    }

    return {
      data: { pending: null, state: sessionState },
      nextStep:
        'Nothing blocking. Poll session_status / await_session_event, or prompt_session.',
    };
  },
});
