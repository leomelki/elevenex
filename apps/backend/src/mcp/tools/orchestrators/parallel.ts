import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { z } from 'zod';
import {
  leadParallelRequests as requests,
  orchestratorPlanEntries as entries,
  sessionCompletionNotices as notices,
  workspaces,
} from '../../../database/schema/index.js';
import { acceptedRequest } from '../../../orchestrators/parallel-tool-access.js';
import {
  defineTool,
  type ToolContext,
  type ToolDefinition,
} from '../../tool-registry/tool.types.js';

/** Recheck after the registry's async guards. No caller-supplied lead or task IDs. */
export function requireCoordinator(ctx: ToolContext) {
  return acceptedRequest(ctx.services.orchestrators.board, ctx.agentSessionId)
    .owner;
}

function assignment(ctx: ToolContext) {
  const owner = requireCoordinator(ctx);
  if (!owner.entryId) return { owner };
  const db = ctx.services.orchestrators.board.db;
  const entry = db
    .select({
      title: entries.title,
      stage: entries.stage,
      queueReason: entries.queueReason,
      taskId: entries.taskId,
      sessionId: entries.agentSessionId,
      decisionId: requests.decisionId,
      eventId: requests.eventId,
      ownershipVersion: workspaces.ownershipVersion,
      currentOwner: workspaces.ownerOrchestratorId,
      expectedOwner: requests.ownerVersion,
      expectedTask: requests.taskId,
      expectedWorker: requests.workerId,
    })
    .from(requests)
    .innerJoin(entries, eq(entries.id, requests.entryId))
    .leftJoin(workspaces, eq(workspaces.id, entries.taskId))
    .where(
      and(
        eq(requests.messageId, owner.messageId),
        eq(entries.orchestratorId, owner.leadId),
        eq(entries.entryKey, owner.entryKey),
        ne(entries.stage, 'released'),
        isNull(workspaces.archivedAt),
      ),
    )
    .get();
  if (
    !entry ||
    (entry.taskId !== null && entry.currentOwner !== owner.leadId) ||
    (entry.expectedTask !== null && entry.expectedTask !== entry.taskId) ||
    (entry.expectedWorker !== null &&
      entry.expectedWorker !== entry.sessionId) ||
    (entry.expectedOwner !== null &&
      entry.expectedOwner !== entry.ownershipVersion)
  )
    throw new ForbiddenException('The parallel assignment changed.');
  return { owner, entry };
}

/** Distinct handles from the canonical Lead catalog, even for shared tool names. */
export const parallelTools: readonly ToolDefinition[] = [
  defineTool({
    name: 'lead_board',
    requiresAgent: true,
    costClass: 'instant',
    description:
      'Read this request’s assignment, stage, decision ID and latest report ID.',
    annotations: { readOnlyHint: true },
    inputShape: {},
    handler: (_, ctx) => {
      const { owner, entry } = assignment(ctx);
      return Promise.resolve({
        data: {
          messageId: owner.messageId,
          entryKey: owner.entryKey,
          phase: owner.phase,
          ...(entry && {
            title: entry.title,
            stage: entry.stage,
            ...(entry.queueReason && { queueReason: entry.queueReason }),
            taskId: entry.taskId,
            sessionId: entry.sessionId,
            decisionId: entry.decisionId,
            eventId: entry.eventId,
          }),
        },
      });
    },
  }),
  defineTool({
    name: 'set_lead_progress',
    requiresAgent: true,
    costClass: 'instant',
    mutates: true,
    invalidatesNavigation: false,
    annotations: { idempotentHint: true },
    description:
      'Replace one public line on this message. Include eventId only when reviewing the assigned report.',
    inputShape: {
      messageId: z.number().int().positive(),
      eventId: z.number().int().positive().optional(),
      text: z.string().trim().min(1).max(240),
      side: z.literal(false).optional(),
    },
    handler: ({ messageId, text, eventId }, ctx) => {
      ctx.services.orchestrators.setRequestProgress(
        ctx.agentSessionId!,
        messageId,
        text,
        eventId,
      );
      return Promise.resolve({ data: { messageId } });
    },
  }),
  defineTool({
    name: 'start_parallel_task',
    requiresAgent: true,
    costClass: 'instant',
    description:
      'Request the one isolated assignment for this message. Existing approvals and task limits apply. Reuse an identical draft on retry.',
    mutates: true,
    annotations: { idempotentHint: true },
    inputShape: {
      title: z.string().trim().min(1).max(160),
      brief: z.string().trim().min(1).max(3000),
      doneWhen: z.string().trim().min(1).max(1500),
      reportSpec: z
        .string()
        .trim()
        .max(1000)
        .default('Report checks, changes and blockers.'),
      scope: z.array(z.string().trim().min(1).max(256)).max(20).default([]),
    },
    handler: (draft, ctx) => {
      if (requireCoordinator(ctx).phase !== 'initial')
        throw new ForbiddenException(
          'Only the initial request can assign work.',
        );
      const data = ctx.services.orchestrators.plan.startParallel(
        ctx.agentSessionId!,
        draft,
      );
      return Promise.resolve({
        data,
        nextStep: 'End your turn. The outcome will return to this request.',
      });
    },
  }),
  defineTool({
    name: 'read_report',
    requiresAgent: true,
    costClass: 'instant',
    description:
      'Read evidence for this assignment’s result using its event ID.',
    annotations: { readOnlyHint: true },
    inputShape: { eventId: z.number().int().positive() },
    handler: ({ eventId }, ctx) => {
      const { owner, entry } = assignment(ctx);
      if (
        owner.phase !== 'outcome' ||
        !owner.entryId ||
        entry?.eventId !== eventId ||
        !entry.expectedTask ||
        !entry.expectedWorker ||
        entry.expectedOwner === null
      )
        throw new NotFoundException('Report not found for this assignment.');
      const report = ctx.services.orchestrators.board.db
        .select({
          kind: notices.kind,
          summary: notices.payload,
          report: notices.replyText,
        })
        .from(notices)
        .where(
          and(
            eq(notices.id, eventId),
            eq(notices.orchestratorId, owner.leadId),
            eq(notices.entryId, owner.entryId),
            inArray(notices.kind, ['completed', 'failed']),
            eq(notices.sessionId, entry.expectedWorker),
            eq(notices.ownershipVersion, entry.expectedOwner),
          ),
        )
        .get();
      if (!report)
        throw new NotFoundException('Report not found for this assignment.');
      return Promise.resolve({ data: report });
    },
  }),
];
