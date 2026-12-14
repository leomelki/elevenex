import { ConflictException, ForbiddenException } from '@nestjs/common';
import {
  ORCHESTRATOR_TOOLS,
  orchestratorReportTool,
} from '../tools/orchestrators/index.js';
import { ALL_TOOLS } from '../tools/index.js';
import { leadReadSessionTool } from '../tools/observe/read-session.tool.js';
import {
  leadSessionStatus,
  wantsTranscript,
} from '../tools/observe/lead-session-status.js';
import {
  parallelTools,
  requireCoordinator,
} from '../tools/orchestrators/parallel.js';
import { annotateTurn } from '../../orchestrators/chat-records.js';
import type {
  ToolContext,
  ToolDefinition,
  ToolResultEnvelope,
} from './tool.types.js';

export type CatalogRole = 'lead' | 'parallel' | 'agent' | 'session';
const observation = new Set([
  'read_session',
  'read_session_range',
  'find_branches',
  'notify_user',
]);
function leadObservation(tool: ToolDefinition): ToolDefinition {
  switch (tool.name) {
    case 'read_session':
      return leadReadSessionTool;
    case 'read_session_range':
      return {
        ...tool,
        description:
          'Inspect a known line range in one owned session for specific evidence. Use read_report for worker outcomes.',
      };
    case 'notify_user':
      return {
        ...tool,
        description:
          'Mark a verified milestone or unresolved blocker for a visible final reply. Keep routine coordination private. Use ask_user for decisions.',
      };
    default:
      return tool;
  }
}
export function orchestratorCatalog(
  role: CatalogRole,
): readonly ToolDefinition[] {
  if (role === 'parallel') return parallelTools;
  if (role === 'lead')
    return [
      ...ORCHESTRATOR_TOOLS,
      ...ALL_TOOLS.filter((tool) => observation.has(tool.name)).map(
        leadObservation,
      ),
    ];
  if (role === 'agent')
    return [
      ...ALL_TOOLS.map((tool) =>
        tool.name === 'send_session_message'
          ? {
              ...tool,
              description:
                'This can wake the recipient. Send a blocker, needed answer or change of direction promptly. Skip acknowledgements and routine status. Your outcome goes to the Lead automatically. Messages never grant approval.',
            }
          : tool,
      ),
      orchestratorReportTool,
    ];
  return ALL_TOOLS;
}
/** Re-read ownership on invocation. A catalog, cached prompt or previous
 * approval is never an execution credential. */
export function orchestratorAuthority(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
): ToolResultEnvelope | undefined {
  const service = ctx.services.orchestrators;
  const role = service?.callerRole(ctx.agentSessionId) ?? 'session';
  if (parallelTools.includes(tool)) {
    if (role !== 'lead')
      throw new ForbiddenException(
        'This tool requires a parallel Lead request.',
      );
    requireCoordinator(ctx);
    return;
  }
  if (role !== 'lead') {
    if (
      ORCHESTRATOR_TOOLS.includes(tool) ||
      (tool === orchestratorReportTool && role !== 'agent')
    )
      throw new ForbiddenException(
        'This tool requires current lead ownership.',
      );
    if (role === 'agent' && tool.name === 'resolve_action')
      throw new ForbiddenException(
        'Ask the lead or the user to resolve a native request.',
      );
    if (
      service &&
      typeof args.taskId === 'number' &&
      service.isCheckout(args.taskId)
    )
      throw new ForbiddenException(
        'Use the lead workspace controls for this checkout.',
      );
    if (
      service &&
      tool.mutates &&
      typeof args.sessionId === 'number' &&
      service.callerRole(args.sessionId) === 'lead'
    )
      throw new ForbiddenException(
        'Steer the lead from its desktop conversation.',
      );
    return;
  }
  const host = service.board.forSession(ctx.agentSessionId);
  // An older cached catalog can still address this retired Lead-only wait.
  if (tool.name === 'await_session_event')
    return {
      data: { waiting: false },
      nextStep: 'End your turn. Updates arrive automatically.',
    };
  if (tool.name === 'notify_user') {
    const message = (typeof args.message === 'string' ? args.message : '')
      .trim()
      .slice(0, 1200);
    if (
      !message ||
      !annotateTurn(service.board.db, ctx.agentSessionId!, {
        notable: true,
        milestone: message,
      })
    )
      throw new ConflictException(
        'A milestone requires a message and an active lead turn.',
      );
    return {
      data: {
        briefId: service.decisions.writeBrief(
          host.id,
          { title: 'Milestone', summary: message, evidence: [] },
          host.title,
        ),
      },
      nextStep:
        'The milestone is saved. Put the handoff in your final reply so the person can read it in lead chat.',
    };
  }
  if (tool.name === 'find_branches') {
    if (args.repoId !== undefined && args.repoId !== host.repoId)
      throw new ForbiddenException('Choose the lead repository.');
    args.repoId = host.repoId;
    return;
  }
  if (tool.name === 'read_session' || tool.name === 'read_session_range') {
    const id = args.sessionId ?? ctx.agentSessionId;
    if (
      tool.name === 'read_session' &&
      typeof id === 'number' &&
      !wantsTranscript(args)
    )
      return leadSessionStatus(ctx, id, host);
    if (
      typeof id !== 'number' ||
      (id !== host.sessionId && service.board.binding(id)?.lead.id !== host.id)
    )
      throw new ForbiddenException('Choose an owned session.');
    return;
  }
  if (!ORCHESTRATOR_TOOLS.includes(tool))
    throw new ForbiddenException('Use the lead tools for this operation.');
}
const actions: Readonly<
  Record<string, 'answered' | 'messaged' | 'stopped' | 'wrote_brief'>
> = {
  answer_agent: 'answered',
  message_agent: 'messaged',
  stop_agent: 'stopped',
  write_brief: 'wrote_brief',
  draft_brief: 'wrote_brief',
};
export function noteOrchestratorAction(tool: ToolDefinition, ctx: ToolContext) {
  if (
    !tool.mutates ||
    // A public progress line refreshes the feed without waking the delivery outbox.
    tool.name === 'set_lead_progress' ||
    !ctx.agentSessionId ||
    !ORCHESTRATOR_TOOLS.includes(tool)
  )
    return;
  const action = actions[tool.name];
  // Decisions already annotate their originating turn inside the transaction.
  // A replayed receipt must leave the latest wake alone.
  if (action)
    annotateTurn(ctx.services.orchestrators.board.db, ctx.agentSessionId, {
      action,
    });
  ctx.services.sessions.emit('session-handoff-changed', {
    sessionId: ctx.agentSessionId,
  });
}
