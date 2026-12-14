import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { LEAD_WORKER_PROVIDERS, type LeadMessage } from '@elevenex/shared';
import {
  defineTool,
  type ToolContext,
  type ToolDefinition,
} from '../../tool-registry/tool.types.js';
import { createHash } from 'node:crypto';
import {
  orchestrators,
  sessionCompletionNotices as notices,
} from '../../../database/schema/index.js';
import { availableToHost } from '../../../orchestrators/parallel-identity.js';
import { recordWorkerAssignment } from '../../../orchestrators/worker-assignment.js';
import { once } from '../../../orchestrators/orchestrator-events.js';
import {
  annotateTurn,
  latestLeadTurn,
} from '../../../orchestrators/chat-records.js';
import {
  LEAD_WAIT_GUIDANCE,
  sessionAssignmentText,
} from '../../../orchestrators/instructions.js';
import { launchSessionPrompt } from '../setup/session-launch-prompt.js';
import { resolveLaunchSelection } from '../setup/session-launch-selection.js';

const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const id = z.number().int().positive(),
  version = z.number().int().nonnegative();
const req = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .describe('Stable request ID; reuse it only for identical inputs.');
const agentOverride = z.object({
  provider: z.enum(LEAD_WORKER_PROVIDERS),
  model: z.string().trim().min(1).max(200).optional(),
  reasoningEffort: z.string().trim().min(1).max(100).optional(),
  fastMode: z.boolean().optional(),
});
const targetSession = id
  .optional()
  .describe(
    'A conversation in this task from lead_board with entryKey. Omit for the assignment conversation.',
  );
const draft = z.object({
  entryKey: key,
  title: z.string().trim().min(1).max(160),
  brief: z.string().trim().min(1).max(3000),
  doneWhen: z.string().trim().min(1).max(1500),
  reportSpec: z
    .string()
    .max(1000)
    .default('Report checks, changes and blockers.'),
  scope: z.array(z.string().min(1).max(256)).max(20).default([]),
  after: z.array(key).max(40).default([]),
  base: z.enum(['default', 'stacked', 'after_merge']).optional(),
  agent: agentOverride.optional().describe('Worker override for this entry. Omit to use the lead’s default worker settings.'),
});
const evidence = z
  .array(
    z.object({
      kind: z.enum(['file', 'session', 'metric', 'pr', 'link', 'artefact']),
      label: z.string().trim().min(1).max(200),
      detail: z.string().max(500).optional(),
      target: z.string().max(1000).optional(),
    }),
  )
  .max(10)
  .default([]);
const brief = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(1200),
  evidence,
  excerpt: z.array(z.string().max(512)).max(20).optional(),
});
const briefDraft = z.object({
  focus: z.string().trim().min(1).max(1000),
  sources: z.array(id).max(10).describe('Event IDs from this lead board.'),
});
const authority = {
  entryKey: key,
  ownershipVersion: version.describe(
    'Use the ownershipVersion from lead_board.',
  ),
};
function lead(ctx: ToolContext) {
  return ctx.services.orchestrators.board.forSession(ctx.agentSessionId);
}
function owned(ctx: ToolContext, k: string, v: number) {
  const host = lead(ctx),
    e = ctx.services.orchestrators.board
      .entries(host.id)
      .find((e) => e.entryKey === k);
  if (!e?.taskId || e.stage === 'released')
    throw new NotFoundException('Refresh lead_board to find an owned task.');
  ctx.services.orchestrators.ownership.task(e.taskId, v, host.id);
  return { host, entry: e, taskId: e.taskId };
}
function launchHash(fields: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
const tool = { costClass: 'instant', requiresAgent: true } as const;
const mutation = { ...tool, mutates: true } as const;

// Keep long posts retrievable without repeating full plans or transcripts.
function publicText(message: LeadMessage, offset: number, size: number) {
  const { id, rootId, author, text, createdAt, cards } = message;
  if (message.side) throw new NotFoundException('Public message not found.');
  if (offset > text.length)
    throw new BadRequestException('Offset exceeds message length.');
  const end = offset + size;
  return {
    id,
    rootId,
    author,
    createdAt,
    text: text.slice(offset, end),
    ...(end < text.length && { nextOffset: end }),
    ...(message.replyCount && {
      replyCount: message.replyCount,
      lastReplyId: message.lastReplyId,
    }),
    ...(cards?.leadDecisionIds && { decisionIds: cards.leadDecisionIds }),
    ...(cards?.leadPlan && {
      planEntries: cards.leadPlan.entries.length,
      planDecisionId: cards.leadPlan.decisionId,
    }),
    ...(cards?.leadHandoff && { handoff: cards.leadHandoff }),
    ...(cards?.leadGoal && { goal: cards.leadGoal.state }),
  };
}

// MCP strips unknown fields. Reject an explicit private target before it can
// silently become a public post.
const publicOnly = z
  .literal(false)
  .optional()
  .describe('Public conversation only. Omit.');

export const ORCHESTRATOR_TOOLS: ToolDefinition[] = [
  defineTool({
    ...tool,
    name: 'read_lead_messages',
    description:
      'Read public posts, active threads or replies oldest first. Follow nextBefore for older pages or messageId and nextOffset for full text.',
    paginated: true,
    inputShape: {
      view: z
        .enum(['main', 'threads'])
        .optional()
        .describe('Defaults to main. Threads sorts roots by latest reply.'),
      rootId: id
        .optional()
        .describe(
          'Public root ID to read its replies. Include for a specific reply.',
        ),
      before: id.optional().describe('Exclusive nextBefore from this view.'),
      limit: id.max(12).default(6).describe('Page size, 1–12. Defaults to 6.'),
      messageId: id
        .max(Number.MAX_SAFE_INTEGER - 1)
        .optional()
        .describe('Fetch one post or reply by ID in this conversation.'),
      offset: version
        .max(64000)
        .optional()
        .describe('UTF-16 nextOffset from the same message.'),
      side: publicOnly,
    },
    handler: (
      { view, rootId, before, limit, messageId, offset, side },
      ctx,
    ) => {
      if (
        (side !== undefined && side !== false) ||
        (view === 'threads' && (rootId || messageId)) ||
        (messageId && before) ||
        (!messageId && offset !== undefined)
      )
        throw new BadRequestException(
          'Choose a public page or a single message.',
        );
      const page = ctx.services.orchestrators.readLeadMessages(
        ctx.agentSessionId!,
        {
          view,
          rootId,
          before: messageId ? messageId + 1 : before,
          limit: messageId ? 1 : limit,
        },
      );
      if (messageId) {
        const item = page.root?.id === messageId ? page.root : page.messages[0];
        if (!item || item.id !== messageId)
          throw new NotFoundException('Public message not found.');
        return Promise.resolve({ data: publicText(item, offset ?? 0, 6000) });
      }
      return Promise.resolve({
        data: {
          ...(page.root && { root: publicText(page.root, 0, 500) }),
          messages: page.messages.map((item) => publicText(item, 0, 500)),
          nextBefore: page.nextBefore,
        },
      });
    },
  }),
  defineTool({
    ...mutation,
    name: 'set_lead_progress',
    description:
      'Replace the public progress line on the current human message. Share a verified result and what comes next. Your final reply still goes to the conversation.',
    annotations: { idempotentHint: true },
    invalidatesNavigation: false,
    inputShape: {
      messageId: id.describe('Current user message ID, even in a thread.'),
      text: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .regex(/^[^\r\n\u2028\u2029]+$/),
      side: publicOnly,
    },
    handler: ({ messageId, text }, ctx) => {
      ctx.services.orchestrators.setLeadProgress(
        ctx.agentSessionId!,
        messageId,
        text,
      );
      return Promise.resolve({ data: { messageId } });
    },
  }),
  defineTool({
    ...mutation,
    name: 'post_lead_message',
    description:
      'Publish an answer directly to main or a thread. A public user post can start a thread. This replaces automatic publication of your final reply for this turn.',
    annotations: { idempotentHint: true },
    invalidatesNavigation: false,
    inputShape: {
      destination: z
        .enum(['main', 'thread'])
        .describe(
          'Main creates a new post. Thread replies under a public root.',
        ),
      rootId: id
        .optional()
        .describe(
          'Required only for thread. Use the root post ID, never a reply ID.',
        ),
      text: z
        .string()
        .trim()
        .min(1)
        .max(16000)
        .describe('User-visible message, up to 16000 characters.'),
      requestId: req,
      side: publicOnly,
    },
    handler: ({ destination, rootId, text, requestId, side }, ctx) => {
      if (
        (side !== undefined && side !== false) ||
        (destination === 'thread'
          ? !rootId
          : destination !== 'main' || rootId !== undefined)
      )
        throw new BadRequestException(
          'Choose main without a rootId or thread with a public rootId.',
        );
      const post = ctx.services.orchestrators.postLeadMessage(
        ctx.agentSessionId!,
        { text, rootId, requestId },
      );
      return Promise.resolve({ data: { id: post.id, rootId: post.rootId } });
    },
  }),
  // The lead catalog has its own narrow show_user contract. It cannot open an arbitrary URL or task.
  defineTool({
    ...mutation,
    name: 'show_user',
    description:
      'Point the person to an owned task’s branch changes or browser in this lead conversation. One handoff per turn; a later call updates it.',
    inputShape: {
      ...authority,
      tool: z
        .enum(['changes', 'browser'])
        .describe('The side view to inspect.'),
      title: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe('What to inspect, in one short line.'),
    },
    handler: (args, ctx) =>
      Promise.resolve().then(() => {
        const { host, entry, taskId } = owned(
          ctx,
          args.entryKey,
          args.ownershipVersion,
        );
        if (
          !annotateTurn(ctx.services.orchestrators.board.db, host.sessionId!, {
            handoff: {
              taskId,
              ownershipVersion: args.ownershipVersion,
              taskTitle: entry.title,
              title: args.title,
              tool: args.tool,
            },
          })
        )
          throw new ConflictException(
            'The lead turn is not available for a handoff.',
          );
        return {
          data: { shown: true, taskId, tool: args.tool },
          nextStep: 'The person can open this tool beside your message.',
        };
      }),
  }),
  defineTool({
    ...tool,
    name: 'lead_board',
    description:
      'Check missing facts. conversations counts open sessions, not workers. See session IDs by state, outstanding follow-ups, asks and outcomes. Use entryKey for detail or workerProvider for models. Updates arrive automatically.',
    inputShape: {
      since: version
        .optional()
        .describe(
          'Compare the lead version only. Live fields can still change.',
        ),
      compact: z
        .boolean()
        .optional()
        .describe(
          'Repeat reads return live status and new events. Set false to reread the full board and latest event page.',
        ),
      beforeEventId: id
        .optional()
        .describe(
          'Pass nextBeforeEventId for older events. Current asks stay visible.',
        ),
      afterEventId: id
        .optional()
        .describe(
          'Only events newer than a previous newestEventId. Keep this bound while paging back.',
        ),
      afterQuestionSessionId: id
        .optional()
        .describe('Pass nextAfterQuestionSessionId for further pending asks.'),
      entryKey: key.optional(),
      workerProvider: z.enum(LEAD_WORKER_PROVIDERS).optional(),
    },
    handler: async (args, ctx) => {
      const paging =
        args.beforeEventId !== undefined ||
        args.afterEventId !== undefined ||
        args.afterQuestionSessionId !== undefined;
      if (paging && (args.workerProvider || args.entryKey))
        throw new BadRequestException(
          'Page events on the board without entryKey or workerProvider.',
        );
      if (args.workerProvider) {
        lead(ctx);
        const [catalog] = await ctx.services.agentRuntime.listModelCatalogs(
          false,
          args.workerProvider,
        );
        return {
          data: {
            provider: args.workerProvider,
            defaultModel: catalog?.providerDefaultModelId ?? null,
            models:
              catalog?.models.slice(0, 100).map((model) => ({
                id: model.id,
                name: model.displayName,
                reasoningEfforts: model.reasoningEfforts,
                fastMode: model.supportsFastMode === true,
              })) ?? [],
          },
        };
      }
      // The lead version cannot invalidate live questions, events, checkout
      // state or machine limits. Always read them, even on a version match.
      const board = ctx.services.orchestrators.readBoard(
        ctx.agentSessionId!,
        args.since,
        args.entryKey,
        {
          beforeEventId: args.beforeEventId,
          afterEventId: args.afterEventId,
          afterQuestionSessionId: args.afterQuestionSessionId,
        },
      );
      if (!('entries' in board)) return { data: board };
      // Remember only the visible page's IDs. A previously reserved coordinator
      // outcome can become visible below a newer ID. History pages are independent.
      if (!paging && ctx.mcpSessionId && board.newestEventId) {
        const key = 'lead-events:' + ctx.agentSessionId;
        const prior = ctx.cursors.get(ctx.mcpSessionId, key);
        const ids = [...board.unprocessedEvents, ...board.recentEvents].map(
          (e) => e.id,
        );
        ctx.cursors.set(ctx.mcpSessionId, key, ids.join(','));
        if (prior && args.compact !== false) {
          const seen = new Set(prior.split(',').map(Number));
          board.unprocessedEvents = board.unprocessedEvents.filter(
            (e) => !seen.has(e.id),
          );
          board.recentEvents = board.recentEvents.filter(
            (e) => !seen.has(e.id),
          );
        }
      }
      // Remember only whether this connection has received this exact goal.
      // Worker updates change the board version without changing the goal.
      const scope = 'lead-goal:' + ctx.agentSessionId;
      const digest = createHash('sha256').update(board.goal).digest('hex');
      const repeated =
        !!ctx.mcpSessionId &&
        ctx.cursors.get(ctx.mcpSessionId, scope) === digest;
      if (!(args.compact ?? (paging || repeated))) {
        if (ctx.mcpSessionId) ctx.cursors.set(ctx.mcpSessionId, scope, digest);
        return { data: board };
      }
      const { goal, entries, ...live } = board;
      return {
        data: {
          ...live,
          compact: true,
          goalPreview: goal.slice(0, 120),
          entries: entries.map(({ report, ...entry }) =>
            report ? { ...entry, hasReport: true } : entry,
          ),
        },
      };
    },
  }),
  defineTool({
    ...mutation,
    name: 'set_plan',
    description:
      'Save up to 40 tasks by stable key. Each gets its own branch and checkout. Dependencies require a base. Launch with start_tasks.',
    inputShape: {
      entries: z.array(draft).max(40),
      remove: z.array(key).max(40).optional(),
      title: z
        .string()
        .trim()
        .min(1)
        .max(60)
        .optional()
        .describe(
          'A short name for the goal, 2–5 words, sentence case, no trailing period (e.g. “Checkout revamp”). Set it with your first plan. It replaces only the automatic name; a title the person chose is kept.',
        ),
    },
    handler: (a, ctx) =>
      Promise.resolve({
        data: ctx.services.orchestrators.plan.set(
          lead(ctx).id,
          a.entries,
          a.remove,
          a.title,
        ),
      }),
  }),
  defineTool({
    ...mutation,
    name: 'start_tasks',
    description:
      'Queue entries by key or draft. Ask first creates a plan decision. Worker replies arrive automatically.',
    inputShape: {
      entries: z
        .array(z.union([key, draft]))
        .min(1)
        .max(40),
      useSavedRef: z
        .boolean()
        .optional()
        .describe(
          'Only for retrying entries whose setup failed to refresh the remote base: start from the last fetched base instead. The failure names that commit and its age; the assignment brief repeats it.',
        ),
      requestId: req,
    },
    handler: (a, ctx) => {
      const s = ctx.services.orchestrators,
        host = lead(ctx);
      const data = once(
        s.board.db,
        `batch:${host.id}:${a.requestId}`,
        a,
        (value) => value,
        () => {
          const drafts = a.entries.filter((v) => typeof v !== 'string');
          if (drafts.length) s.plan.set(host.id, drafts);
          const result = s.plan.start(
            host.id,
            a.entries.map((v) => (typeof v === 'string' ? v : v.entryKey)),
            { useSavedRef: a.useSavedRef },
          );
          return {
            decisionId: result.decisionId,
            entries: result.entries.map((e) => ({
              entryKey: e.entryKey,
              ...(e.taskId && {
                taskId: e.taskId,
                sessionId: e.agentSessionId,
                ownershipVersion: e.ownershipVersion,
              }),
              stage: e.stage,
              queueReason: e.queueReason,
            })),
          };
        },
      );
      return Promise.resolve({ data, nextStep: LEAD_WAIT_GUIDANCE });
    },
  }),
  defineTool({
    ...mutation,
    name: 'message_agent',
    description:
      'Continue the same assignment only. Compare the task objective and session assignment via lead_board(entryKey). Pending means saved. Reuse requestId on retry.',
    inputShape: {
      ...authority,
      sessionId: targetSession,
      continuity: z
        .object({
          assignmentId: z.string().regex(/^[a-f0-9]{24}$/),
          reason: z.string().trim().min(20).max(400),
        })
        .optional()
        .describe(
          'Required unless responding to this worker’s own wake. Give its assignmentId and the specific prior work this follow-up depends on.',
        ),
      replacePendingId: id
        .optional()
        .describe(
          'With a new requestId, replace this exact unsent messageId in the same session. Include all still-relevant instructions. Fails if dispatch has begun.',
        ),
      text: z.string().trim().min(1).max(16000),
      requestId: req,
    },
    handler: async (a, ctx) => {
      const { host, taskId } = owned(ctx, a.entryKey, a.ownershipVersion);
      const data = await ctx.services.orchestrators.agents.message(
        {
          taskId,
          expectedOwnershipVersion: a.ownershipVersion,
          text: a.text,
          requestId: a.requestId,
        },
        host.id,
        a.sessionId,
        a.replacePendingId,
        a.continuity,
      );
      return {
        data,
        nextStep:
          data.delivery === 'pending'
            ? 'Saved for delivery when this session settles. Do not resend. ' +
              LEAD_WAIT_GUIDANCE
            : data.delivery === 'dropped'
              ? 'Withdrawn. This retry did not send anything.'
              : data.delivery === 'unconfirmed' ||
                  data.delivery === 'dispatching'
                ? 'Delivery is uncertain. Do not resend. Inspect the original session if needed.'
                : LEAD_WAIT_GUIDANCE,
      };
    },
  }),
  defineTool({
    ...mutation,
    name: 'answer_agent',
    description:
      'Answer one live native question. Permission approvals must go through ask_user and the desktop.',
    inputShape: {
      ...authority,
      sessionId: id,
      pendingActionKey: z.string().max(1200),
      answer: z.string().trim().min(1).max(2000),
    },
    handler: async (a, ctx) => {
      const { host, taskId } = owned(ctx, a.entryKey, a.ownershipVersion),
        prefix = `session:${a.sessionId}:`;
      if (!a.pendingActionKey.startsWith(prefix))
        throw new BadRequestException('Use the action key from lead_board.');
      return {
        data: await ctx.services.orchestrators.agents.answerAgent(
          host.id,
          taskId,
          a.ownershipVersion,
          a.sessionId,
          a.pendingActionKey.slice(prefix.length),
          a.answer,
          'lead',
        ),
        nextStep: LEAD_WAIT_GUIDANCE,
      };
    },
  }),
  defineTool({
    ...mutation,
    name: 'stop_agent',
    description:
      'Interrupt the current turn of a conversation in an owned task. Leaves its branch and checkout intact.',
    inputShape: { ...authority, sessionId: targetSession, requestId: req },
    handler: async (a, ctx) => {
      const { host, taskId } = owned(ctx, a.entryKey, a.ownershipVersion);
      return {
        data: await ctx.services.orchestrators.agents.stop(
          {
            taskId,
            expectedOwnershipVersion: a.ownershipVersion,
            requestId: a.requestId,
          },
          host.id,
          a.sessionId,
        ),
      };
    },
  }),
  defineTool({
    ...mutation,
    name: 'start_session',
    description:
      'Open a fresh session for independent work within this task objective. Use a new task for a different objective. Separate edits or use readOnly. Reports arrive automatically.',
    inputShape: {
      ...authority,
      title: z.string().trim().min(1).max(160),
      brief: z.string().trim().min(1).max(6000),
      reportSpec: z
        .string()
        .max(1000)
        .default('Report findings, changes and blockers.'),
      readOnly: z
        .boolean()
        .default(false)
        .describe('Ask the conversation to inspect only and leave the checkout unchanged.'),
      agent: agentOverride
        .optional()
        .describe('Worker override. Omit to use the entry’s or the lead’s default worker.'),
      requestId: req,
    },
    handler: async (a, ctx) => {
      const { host, entry, taskId } = owned(ctx, a.entryKey, a.ownershipVersion);
      const { sessions, tasks, agentRuntime, orchestrators } = ctx.services;
      const preset = a.agent ?? entry.agent ?? host.taskPreset;
      const launch = {
        key: launchHash(['lead-session', host.id, taskId, a.requestId]),
        fingerprint: launchHash([a.title, a.brief, a.reportSpec, a.readOnly, preset]),
        hasPrompt: true,
      };
      const prior = sessions.getSessionLaunch(launch);
      if (!prior) orchestrators.taskLifecycle.assertSessionCapacity(taskId);
      const session = prior
        ? await sessions.findOne(prior.sessionId)
        : await (async () => {
            const task = await tasks.record(taskId);
            const agentSelection = await resolveLaunchSelection(
              ctx,
              preset.provider,
              preset.model,
              preset.reasoningEffort,
            );
            ctx.signal.throwIfAborted();
            const created = await sessions.create({
              repoId: task.repoId,
              workspaceId: taskId,
              name: a.title.slice(0, 96),
              surface: 'session',
              activeAgentProvider: preset.provider,
              ...(agentSelection && { agentSelection }),
              launch,
              signal: ctx.signal,
            });
            if (preset.fastMode !== undefined)
              await agentRuntime
                .getProviderFeature(preset.provider, 'setFastMode')
                .setFastMode(created.id, preset.fastMode);
            return created;
          })();
      const promptStatus = await launchSessionPrompt(
        session,
        sessionAssignmentText({
          title: a.title,
          brief: a.brief,
          reportSpec: a.reportSpec,
          readOnly: a.readOnly,
          owner: host.title,
          taskId,
          assignmentSessionId: entry.agentSessionId,
        }),
        ctx,
      );
      if (
        promptStatus === 'accepted' ||
        promptStatus === 'running' ||
        promptStatus === 'queued'
      )
        recordWorkerAssignment(
          orchestrators.board.db,
          host.id,
          entry.id,
          a.ownershipVersion,
          session.id,
          a,
        );
      return {
        data: { taskId, sessionId: session.id, promptStatus },
        nextStep: LEAD_WAIT_GUIDANCE,
      };
    },
  }),
  defineTool({
    ...mutation,
    name: 'close_task',
    description:
      'Close an owned task whose outcome is recorded and whose checkout is no longer needed: merged work, finished research, or an abandoned attempt. Frees the checkout for reuse. The branch, commits and conversations are kept, and reopen_task restores them. Requires a clean checkout and no running work. Keep tasks with an open pull request or an expected follow-up.',
    inputShape: {
      ...authority,
      outcome: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .describe('One line recording why the task is done, e.g. “Findings reported” or “Superseded by api-v2”.'),
    },
    handler: async (a, ctx) => {
      const { host, entry, taskId } = owned(ctx, a.entryKey, a.ownershipVersion);
      return {
        data: await ctx.services.orchestrators.taskLifecycle.close(
          host.id,
          entry,
          taskId,
          a.outcome,
        ),
      };
    },
  }),
  defineTool({
    ...mutation,
    name: 'reopen_task',
    description:
      'Reopen a closed owned task when its branch needs more work. Prepares a checkout on the same branch, restores its conversations and returns the entry to reported, so message_agent and start_session work again. Follow up on merged work with a new entry from the default branch instead.',
    inputShape: authority,
    handler: async (a, ctx) => {
      const { host, entry, taskId } = owned(ctx, a.entryKey, a.ownershipVersion);
      const data = await ctx.services.orchestrators.taskLifecycle.reopen(
        host.id,
        entry,
        taskId,
        ctx.signal,
      );
      return {
        data,
        ...(data.taskState === 'preparing'
          ? { nextStep: 'The checkout is still preparing. Check lead_board before messaging it.' }
          : {}),
      };
    },
  }),
  defineTool({
    ...mutation,
    name: 'propose_git_action',
    description:
      'Push the owned task branch, open a draft PR, or request an exact-target approval for merge, force-push or branch deletion. Returns a durable job or decision.',
    inputShape: {
      ...authority,
      action: z.enum([
        'push',
        'draft_pr',
        'merge',
        'force_push',
        'delete_branch',
      ]),
      pr: id.optional(),
      title: z.string().min(1).max(200).optional(),
      body: z.string().max(3000).optional(),
      requestId: req,
    },
    handler: async (a, ctx) => {
      const { host, taskId } = owned(ctx, a.entryKey, a.ownershipVersion);
      return {
        data: await ctx.services.orchestrators.gitJobs.propose(host.id, {
          ...a,
          taskId,
        }),
      };
    },
  }),
  defineTool({
    ...mutation,
    name: 'release_task',
    description:
      'Give this task back to the person when they should own it from now on. Running work continues, its checkout stays open, and future questions go to them. To free a checkout you no longer need, use close_task instead.',
    inputShape: { ...authority, requestId: req },
    handler: (a, ctx) => {
      const { taskId } = owned(ctx, a.entryKey, a.ownershipVersion);
      return Promise.resolve({
        data: ctx.services.orchestrators.ownership.move(
          {
            taskId,
            expectedOwnershipVersion: a.ownershipVersion,
            requestId: a.requestId,
          },
          null,
        ),
      });
    },
  }),
  defineTool({
    ...mutation,
    name: 'ask_user',
    description:
      'Open or improve one durable decision with a short brief. Returns immediately; the answer wakes you. To escalate a native action pass its exact pendingActionKey.',
    inputShape: {
      kind: z.enum(['question', 'approval']).default('question'),
      question: z.string().trim().min(1).max(300),
      options: z
        .array(
          z.object({
            label: z.string().trim().min(1).max(160),
            detail: z.string().max(400).optional(),
            suggested: z.boolean().optional(),
          }),
        )
        .max(5),
      brief: z.union([
        brief,
        z.object({ briefId: id }),
        z.object({ draft: briefDraft }),
        z.object({ text: z.string().trim().min(1).max(1200), evidence }),
      ]),
      pendingActionKey: z.string().max(1200).optional(),
      requestId: req,
    },
    handler: async (a, ctx) => {
      const s = ctx.services.orchestrators,
        host = lead(ctx);
      const sessionId = ctx.agentSessionId!;
      let sourceSessionId: number | undefined, turnId: number | undefined;
      if (a.pendingActionKey) {
        const match = /^session:(\d+):(.+)$/.exec(a.pendingActionKey);
        if (!match)
          throw new BadRequestException('Invalid native pending action key.');
        sourceSessionId = Number(match[1]);
        turnId = latestLeadTurn(s.board.db, sessionId)?.id;
        const p = await s.agents.pending(sourceSessionId);
        if (
          !p ||
          p.id !== match[2] ||
          (p.kind === 'permission') !== (a.kind === 'approval')
        )
          throw new ConflictException(
            'The source action changed. Read lead_board.',
          );
        if (p.kind === 'permission' && a.question !== p.title.slice(0, 300))
          throw new ConflictException(
            'Show the exact native permission title in the approval.',
          );
      }
      const data = once(
        s.board.db,
        `ask:${host.id}:${a.requestId}`,
        a,
        (value) => value,
        () => {
          let entryId: number | undefined;
          if (sourceSessionId !== undefined) {
            // The provider lookup can outlive a host or turn. Check under the
            // same write lock as the brief, decision and native card.
            const current = s.board.forSession(sessionId);
            const turn = latestLeadTurn(s.board.db, sessionId);
            if (
              current.id !== host.id ||
              current.sessionId !== sessionId ||
              !turn ||
              turn.id !== turnId ||
              turn.delivery?.completed
            )
              throw new ConflictException(
                'The lead turn changed during the request.',
              );
            const binding = s.board.binding(sourceSessionId);
            if (!binding || binding.lead.id !== host.id)
              throw new ConflictException(
                'The source action changed. Read lead_board.',
              );
            entryId = binding.entry.id;
          }
          const d = s.decisions.raise(host.id, {
            ...a,
            sourceSessionId,
            entryId,
            brief:
              'draft' in a.brief
                ? {
                    briefId: s.briefs.request(
                      host.id,
                      a.question.slice(0, 200),
                      a.brief.draft.focus,
                      a.brief.draft.sources,
                    ),
                  }
                : 'text' in a.brief
                  ? {
                      title: a.question.slice(0, 200),
                      summary: a.brief.text,
                      evidence: a.brief.evidence,
                    }
                  : a.brief,
          });
          return { decisionId: d.id, state: d.state };
        },
      );
      return { data };
    },
  }),
  defineTool({
    ...mutation,
    name: 'withdraw_decision',
    description: 'Withdraw a decision that no longer needs a human answer.',
    inputShape: { decisionId: id, reason: z.string().trim().min(1).max(300) },
    handler: (a, ctx) =>
      Promise.resolve({
        data: ctx.services.orchestrators.decisions.withdraw(
          lead(ctx).id,
          a.decisionId,
          a.reason,
        ),
      }),
  }),
  defineTool({
    ...mutation,
    name: 'write_brief',
    description:
      'Save a bounded immutable brief. Reference its ID in ask_user.',
    inputShape: { brief, requestId: req },
    handler: (a, ctx) => {
      const s = ctx.services.orchestrators,
        host = lead(ctx);
      return Promise.resolve({
        data: once(
          s.board.db,
          `brief:${host.id}:${a.requestId}`,
          a,
          (v) => v,
          () => ({
            briefId: s.decisions.writeBrief(host.id, a.brief, host.title),
          }),
        ),
      });
    },
  }),
  defineTool({
    ...mutation,
    name: 'draft_brief',
    description:
      'Draft a bounded brief asynchronously from the event reports for this lead. Attach the brief ID to ask_user.',
    inputShape: { draft: briefDraft, requestId: req },
    handler: (a, ctx) => {
      const s = ctx.services.orchestrators,
        host = lead(ctx);
      return Promise.resolve({
        data: once(
          s.board.db,
          `draft:${host.id}:${a.requestId}`,
          a,
          (v) => v,
          () => ({
            briefId: s.briefs.request(
              host.id,
              a.draft.focus.slice(0, 200),
              a.draft.focus,
              a.draft.sources,
            ),
          }),
        ),
      });
    },
  }),
  defineTool({
    ...tool,
    name: 'read_brief',
    description:
      'Read the evidence and summary of a brief belonging to this lead.',
    inputShape: { briefId: id },
    handler: (a, ctx) => {
      const host = lead(ctx),
        b = ctx.services.orchestrators.decisions.brief(a.briefId);
      if (b.leadId !== host.id) throw new NotFoundException('Brief not found.');
      return Promise.resolve({ data: b });
    },
  }),
  defineTool({
    ...tool,
    name: 'read_report',
    description:
      'Read one owned report when the supplied summary lacks evidence. Use the event ID from an update or lead_board.',
    inputShape: { eventId: id },
    handler: (a, ctx) => {
      const host = lead(ctx),
        db = ctx.services.orchestrators.board.db;
      const r = db
        .select({
          kind: notices.kind,
          sessionId: notices.sessionId,
          entryId: notices.entryId,
          summary: notices.payload,
          report: notices.replyText,
        })
        .from(notices)
        .innerJoin(orchestrators, eq(orchestrators.id, notices.orchestratorId))
        .where(
          and(
            eq(notices.id, a.eventId),
            eq(notices.orchestratorId, host.id),
            availableToHost(db),
          ),
        )
        .get();
      if (!r) throw new NotFoundException('Report not found.');
      return Promise.resolve({ data: r });
    },
  }),
  defineTool({
    ...mutation,
    name: 'add_rule',
    description:
      'Remember a user-authorized preference from a decision. Rules never grant permission for privileged actions.',
    inputShape: {
      fromDecisionId: id,
      text: z.string().trim().min(1).max(300),
      scope: z.string().trim().min(1).max(200),
    },
    handler: (a, ctx) =>
      Promise.resolve({
        data: ctx.services.orchestrators.decisions.addRule(
          lead(ctx).id,
          a.fromDecisionId,
          a.text,
          a.scope,
        ),
      }),
  }),
  defineTool({
    ...mutation,
    name: 'finish_goal',
    description:
      'Record completion after every entry has an outcome. Give one final handoff. The lead stays open for follow-ups.',
    inputShape: {
      walkthrough: z.string().trim().min(1).max(1200),
      requestId: req,
    },
    handler: (a, ctx) => {
      const s = ctx.services.orchestrators,
        host = lead(ctx);
      return Promise.resolve({
        data: once(
          s.board.db,
          `finish:${host.id}:${a.requestId}`,
          a,
          (v) => v,
          () => s.finishGoal(host.id, a.walkthrough),
        ),
        nextStep: 'Give the person the final handoff in lead chat.',
      });
    },
  }),
];
export const orchestratorReportTool = defineTool({
  ...mutation,
  name: 'report_to_lead',
  description:
    'Enrich the automatic report for this turn with your outcome, checks and evidence. Last report in the turn wins.',
  inputShape: {
    status: z.enum(['done', 'blocked', 'partial']),
    summary: z.string().trim().min(1).max(1000),
    checks: z
      .array(
        z.object({ name: z.string().max(100), result: z.string().max(200) }),
      )
      .max(12)
      .default([]),
    evidence: z.array(z.string().max(256)).max(10).default([]),
  },
  handler: (a, ctx) =>
    Promise.resolve({
      data: ctx.services.orchestrators.activity.enrich(
        ctx.agentSessionId!,
        [
          a.status + ': ' + a.summary,
          ...a.checks.map((c) => c.name + ': ' + c.result),
          ...a.evidence,
        ].join('\n'),
      ),
    }),
});
