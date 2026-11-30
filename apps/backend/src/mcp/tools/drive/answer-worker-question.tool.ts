import { z } from 'zod';
import type { ClaudeUserInputRequest } from '../../../claude-runtime/claude-runtime.types.js';
import { defineTool, ToolError } from '../../tool-registry/tool.types.js';
import { resolveSessionProvider } from './provider.util.js';

export const answerWorkerQuestionTool = defineTool({
  name: 'answer_worker_question', title: 'Answer a worker question', requiresAgent: true, mutates: true, costClass: 'scoped',
  description: 'Answer the current structured question from your own delegate using its requestId and question IDs from get_pending_action. Use established requirements or a real user decision. Permission and confirmation requests keep their separate approval flow.',
  inputShape: {
    sessionId: z.number().int().positive().describe('Your assigned worker session.'),
    requestId: z.string().min(1).max(1000).describe('Current user-input request ID from get_pending_action.'),
    answers: z.record(z.string().min(1).max(1000), z.union([z.string().trim().min(1).max(4000), z.array(z.string().trim().min(1).max(4000)).min(1).max(16)]))
      .refine(answers => Object.keys(answers).length <= 20).describe('Answer for each current question keyed by its ID.'),
  },
  handler: async ({ sessionId, requestId, answers }, ctx) => {
    const { session, provider } = await resolveSessionProvider(ctx, sessionId);
    if (ctx.agentSessionId === null || session.delegatedBySessionId !== ctx.agentSessionId)
      throw new ToolError({ code: 'not_your_delegate', message: 'Choose a worker assigned to this conversation.' });
    const runtime = ctx.services.agentRuntime.getProvider(provider);
    const state = await runtime.getRuntimeState(sessionId, { initialize: false }) as { pendingUserInputRequest?: ClaudeUserInputRequest };
    const pending = state.pendingUserInputRequest;
    if (pending?.requestId !== requestId || pending.decision || pending.mode === 'url' || !pending.questions?.length)
      throw new ToolError({ code: 'worker_question_changed', message: 'Recheck the worker’s current pending question.' });
    if (pending.questions.length !== Object.keys(answers).length || pending.questions.some(q => !Object.hasOwn(answers, q.id ?? q.question)))
      throw new ToolError({ code: 'invalid_worker_answers', message: 'Supply an answer for each current question using the exact question IDs.' });
    ctx.signal.throwIfAborted();
    await ctx.services.agentRuntime.getProviderFeature(provider, 'answerUserInput')
      .answerUserInput(sessionId, requestId, 'accept', answers, { requirePending: true });
    return { data: { sessionId, requestId, answered: true }, deepLink: ctx.deepLink.session(sessionId) };
  },
});
