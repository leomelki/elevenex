import { z } from 'zod';
import { isTaskArtefactId, isTaskArtefactLabel } from '@elevenex/shared';
import { defineTool, ToolError } from '../tool-registry/tool.types.js';

const positive = z.number().int().safe().positive();
const label = (max: number) => z.string().trim().refine(value => isTaskArtefactLabel(value, max));
const caller = (id: number | null) => {
  if (id === null) throw new ToolError({ code: 'orchestrator_required', message: 'Use this tool from a repository orchestrator.' });
  return id;
};

export const ORCHESTRATOR_TOOLS = [
  defineTool({
    name: 'ask_orchestrator_user', title: 'Post a decision to the orchestrator inbox', requiresAgent: true,
    mutates: true, costClass: 'scoped', annotations: { idempotentHint: true },
    description: 'Post a user decision in your repository orchestrator. Include either a short Markdown brief or an exact published artefact from your work. Returns a durable question ID and pinned artefact address. The human answer returns to this conversation. Continue other work while waiting.',
    inputShape: {
      requestId: z.string().trim().min(1).max(128), question: label(240),
      options: z.array(label(160)).max(4).refine(items => new Set(items).size === items.length, 'Use distinct choices.').default([]),
      source: z.object({ sessionId: positive, requestId: z.string().trim().min(1).max(1000).optional() }).optional()
        .describe('When forwarding a worker question, identify its session and its pending input request ID if available.'),
      recommendation: z.string().trim().min(1).max(500).optional(),
      brief: z.string().trim().min(1).max(4000).optional().describe('What feature is affected, why a choice is needed and what changes under the alternatives.'),
      artefact: z.object({ taskId: positive, id: z.string().refine(isTaskArtefactId), revision: positive }).optional(),
    },
    handler: async (args, ctx) => ({ data: await ctx.services.orchestratorQuestions.post(caller(ctx.agentSessionId), args, ctx.signal) }),
  }),
  defineTool({
    name: 'collect_orchestrator_result', title: 'Collect an unconfirmed worker return', requiresAgent: true,
    mutates: true, costClass: 'instant', annotations: { idempotentHint: true },
    description: 'Collect a specific unconfirmed delivery from get_orchestrator_work. Returns its saved worker outcome and excerpt, and acknowledges that assignment without re-sending a prompt.',
    inputShape: { assignmentId: positive },
    handler: async ({ assignmentId }, ctx) => {
      const sessionId = caller(ctx.agentSessionId);
      ctx.services.orchestrators.get(sessionId);
      const result = ctx.services.sessions.delegationHandoffs.outbox.collectReturn(sessionId, assignmentId);
      if (!result) throw new ToolError({ code: 'return_unavailable', message: 'Choose an unconfirmed assignment from your orchestrator inventory.' });
      ctx.services.sessions.invalidateOrchestratorInbox();
      return { data: { assignmentId, ...result }, deepLink: ctx.deepLink.session(result.sessionId) };
    },
  }),
  defineTool({
    name: 'get_orchestrator_work', title: 'Read my tasks and decisions', requiresAgent: true,
    costClass: 'instant', annotations: { readOnlyHint: true },
    description: 'Read a bounded page of the tasks and user decisions owned by your repository orchestrator. Includes worker IDs, task states, pinned artefact references and saved answers. Pass answered:true to see resolved questions.',
    inputShape: { tasksAfter: positive.optional(), questionsAfter: positive.optional(), answered: z.boolean().optional() },
    handler: async (args, ctx) => ({ data: ctx.services.orchestrators.work({ ...args, sessionId: caller(ctx.agentSessionId) }) }),
  }),
];
