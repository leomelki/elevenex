import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import type {
  LeadAgentPreset,
  LeadBrief,
  LeadDecision,
  LeadDetail,
  LeadPlanEntry,
  LeadSummary,
  SessionChatRecord,
} from '@elevenex/shared';
import { projects } from './projects.schema.js';
import { repos } from './repos.schema.js';
import { sessions } from './sessions.schema.js';
import { workspaces } from './workspaces.schema.js';

const timestamp = (name: string) =>
  text(name)
    .notNull()
    .$defaultFn(() => new Date().toISOString());
export const orchestrators = sqliteTable(
  'orchestrators',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repoId: integer('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    checkoutWorkspaceId: integer('checkout_workspace_id')
      .unique()
      .references(() => workspaces.id, { onDelete: 'set null' }),
    sessionId: integer('session_id')
      .unique()
      .references(() => sessions.id, { onDelete: 'set null' }),
    requestId: text('request_id').notNull().unique(),
    fingerprint: text('fingerprint').notNull(),
    title: text('title').notNull(),
    goal: text('goal').notNull(),
    goalCompletedAt: text('goal_completed_at'),
    messagesReadThroughId: integer('messages_read_through_id'),
    autonomy: text('autonomy').$type<LeadSummary['autonomy']>().notNull(),
    taskPreset: text('task_preset', { mode: 'json' })
      .$type<LeadAgentPreset>()
      .notNull(),
    leadAgent: text('lead_agent', { mode: 'json' })
      .$type<LeadDetail['leadAgent']>()
      .notNull(),
    taskLimit: integer('task_limit').notNull().default(6),
    quietBudgetSec: integer('quiet_budget_sec').notNull().default(600),
    longCommandBudgetSec: integer('long_command_budget_sec')
      .notNull()
      .default(2700),
    thinking: integer('thinking', { mode: 'boolean' }).notNull().default(false),
    /** A provider may report an error while tearing down an explicitly stopped turn. */
    turnInterrupted: integer('turn_interrupted', { mode: 'boolean' }).notNull().default(false),
    costMicros: integer('cost_micros'),
    billedTokens: integer('billed_tokens').notNull().default(0),
    budgetCents: integer('budget_cents'),
    checkoutRef: text('checkout_ref'),
    checkoutCommit: text('checkout_commit'),
    checkoutRefreshedAt: text('checkout_refreshed_at'),
    state: text('state')
      .$type<LeadSummary['state']>()
      .notNull()
      .default('active'),
    health: text('health')
      .$type<LeadSummary['health']>()
      .notNull()
      .default('ok'),
    error: text('error'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at'),
    updatedAt: timestamp('updated_at'),
    closedAt: text('closed_at'),
  },
  (t) => [
    index('orchestrator_project_page_idx').on(t.projectId, t.state, t.id),
    index('orchestrator_closed_page_idx')
      .on(t.closedAt, t.id)
      .where(sql`${t.state}='closed'`),
    index('orchestrator_closed_project_idx')
      .on(t.projectId, t.closedAt, t.id)
      .where(sql`${t.state}='closed'`),
    index('orchestrator_state_idx').on(t.state, t.id),
  ],
);

export const orchestratorPlanEntries = sqliteTable(
  'orchestrator_plan_entries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    orchestratorId: integer('orchestrator_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    entryKey: text('entry_key').notNull(),
    position: integer('position').notNull(),
    title: text('title').notNull(),
    brief: text('brief').notNull(),
    doneWhen: text('done_when').notNull(),
    reportSpec: text('report_spec').notNull(),
    scope: text('scope', { mode: 'json' }).$type<readonly string[]>().notNull(),
    after: text('after', { mode: 'json' }).$type<readonly string[]>().notNull(),
    base: text('base').$type<LeadPlanEntry['base']>().notNull(),
    agent: text('agent', { mode: 'json' }).$type<LeadAgentPreset>(),
    origin: text('origin')
      .$type<LeadPlanEntry['origin']>()
      .notNull()
      .default('planned'),
    taskId: integer('task_id').references(() => workspaces.id, {
      onDelete: 'set null',
    }),
    agentSessionId: integer('agent_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    stage: text('stage')
      .$type<LeadPlanEntry['stage']>()
      .notNull()
      .default('planned'),
    queueReason: text('queue_reason'),
    approved: integer('approved', { mode: 'boolean' }).notNull().default(false),
    pr: text('pr', { mode: 'json' }).$type<NonNullable<LeadPlanEntry['pr']>>(),
    startRequestId: text('start_request_id').unique(),
    lastReport: text('last_report'),
    lastActivityAt: text('last_activity_at'),
    createdAt: timestamp('created_at'),
    updatedAt: timestamp('updated_at'),
  },
  (t) => [
    uniqueIndex('orchestrator_entry_key_idx').on(t.orchestratorId, t.entryKey),
    index('orchestrator_entry_order_idx').on(t.orchestratorId, t.position),
    index('orchestrator_entry_task_idx').on(t.taskId, t.stage),
    index('orchestrator_entry_stage_idx').on(t.stage, t.orchestratorId),
  ],
);

export const orchestratorBriefs = sqliteTable(
  'orchestrator_briefs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    orchestratorId: integer('orchestrator_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    evidence: text('evidence', { mode: 'json' })
      .$type<LeadBrief['evidence']>()
      .notNull(),
    draft: text('draft', { mode: 'json' }).$type<{
      focus: string;
      eventIds: readonly number[];
    }>(),
    excerpt: text('excerpt', { mode: 'json' }).$type<readonly string[]>(),
    source: text('source').notNull(),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at'),
  },
  (t) => [
    index('orchestrator_brief_owner_idx').on(t.orchestratorId, t.id),
    index('orchestrator_pending_brief_idx')
      .on(t.id)
      .where(sql`${t.draft} is not null`),
  ],
);

export const orchestratorDecisions = sqliteTable(
  'orchestrator_decisions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    orchestratorId: integer('orchestrator_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    entryId: integer('entry_id').references(() => orchestratorPlanEntries.id, {
      onDelete: 'set null',
    }),
    sourceSessionId: integer('source_session_id').references(
      () => sessions.id,
      { onDelete: 'set null' },
    ),
    pendingActionKey: text('pending_action_key'),
    kind: text('kind').$type<LeadDecision['kind']>().notNull(),
    question: text('question').notNull(),
    options: text('options', { mode: 'json' })
      .$type<LeadDecision['options']>()
      .notNull(),
    briefId: integer('brief_id').references(() => orchestratorBriefs.id, {
      onDelete: 'set null',
    }),
    approvalAction: text('approval_action', { mode: 'json' }).$type<
      NonNullable<LeadDecision['approvalAction']>
    >(),
    sourceDelivery: text('source_delivery', {
      enum: ['pending', 'resolved', 'stale'],
    }),
    sourceOwnerVersion: integer('source_owner_version'),
    planBatch: text('plan_batch', { mode: 'json' }).$type<readonly number[]>(),
    state: text('state')
      .$type<LeadDecision['state']>()
      .notNull()
      .default('open'),
    withdrawReason: text('withdraw_reason'),
    answer: text('answer', { mode: 'json' }).$type<LeadDecision['answer']>(),
    answerRequestId: text('answer_request_id').unique(),
    escalatedBy: text('escalated_by')
      .$type<LeadDecision['escalatedBy']>()
      .notNull()
      .default('lead'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at'),
    answeredAt: text('answered_at'),
  },
  (t) => [
    index('orchestrator_source_delivery_idx').on(t.sourceDelivery, t.id),
    index('orchestrator_decision_queue_idx').on(t.state, t.id),
    index('orchestrator_decision_owner_idx').on(
      t.orchestratorId,
      t.state,
      t.id,
    ),
    uniqueIndex('orchestrator_pending_key_idx')
      .on(t.pendingActionKey)
      .where(sql`${t.state} in ('drafting','open')`),
  ],
);

export const orchestratorRules = sqliteTable(
  'orchestrator_rules',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    orchestratorId: integer('orchestrator_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    scope: text('scope').notNull(),
    fromDecisionId: integer('from_decision_id')
      .unique()
      .references(() => orchestratorDecisions.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at'),
    revokedAt: text('revoked_at'),
  },
  (t) => [
    index('orchestrator_rule_owner_idx').on(t.orchestratorId, t.revokedAt),
  ],
);

/** Creation intents survive asynchronous worktree allocation. A dispatch fence
 * separates safe setup recovery from a prompt with unknown provider acceptance. */
export const orchestratorLaunches = sqliteTable(
  'orchestrator_launches',
  {
    key: text('key').primaryKey(),
    fingerprint: text('fingerprint').notNull(),
    kind: text('kind', { enum: ['lead', 'assignment', 'task'] }).notNull(),
    orchestratorId: integer('orchestrator_id').references(
      () => orchestrators.id,
      { onDelete: 'cascade' },
    ),
    entryId: integer('entry_id').references(() => orchestratorPlanEntries.id, {
      onDelete: 'cascade',
    }),
    repoId: integer('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    taskId: integer('task_id').references(() => workspaces.id, {
      onDelete: 'cascade',
    }),
    sessionId: integer('session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    setup: text('setup', { mode: 'json' })
      .$type<{
        name: string;
        branch?: string;
        base?: string;
        mode?: 'new' | 'existing';
        preset: LeadAgentPreset;
        permissions?: string;
        /** Explicitly start from the saved base after a failed remote refresh. */
        useSavedRef?: boolean;
        /** A lead conversation that replaces this earlier session. */
        continuedFrom?: number;
      }>()
      .notNull(),
    prompt: text('prompt').notNull(),
    state: text('state', {
      enum: [
        'preparing',
        'dispatching',
        'accepted',
        'failed',
        'unconfirmed',
        'cancelled',
      ],
    })
      .notNull()
      .default('preparing'),
    error: text('error'),
    createdAt: timestamp('created_at'),
  },
  (t) => [
    index('orchestrator_launch_state_idx').on(t.state),
    index('orchestrator_launch_entry_idx').on(t.entryId),
  ],
);

export const orchestratorGitJobs = sqliteTable(
  'orchestrator_git_jobs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    key: text('key').notNull().unique(),
    fingerprint: text('fingerprint').notNull(),
    orchestratorId: integer('orchestrator_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    taskId: integer('task_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownershipVersion: integer('ownership_version').notNull(),
    decisionId: integer('decision_id')
      .unique()
      .references(() => orchestratorDecisions.id, { onDelete: 'set null' }),
    action: text('action', {
      enum: ['push', 'draft_pr', 'merge', 'force_push', 'delete_branch'],
    }).notNull(),
    target: text('target', { mode: 'json' })
      .$type<{
        repository: string;
        remoteHash: string;
        branch: string;
        base: string;
        commit: string;
        remoteCommit: string | null;
        pr: number | null;
        title: string;
        body: string;
      }>()
      .notNull(),
    state: text('state', {
      enum: [
        'approval',
        'ready',
        'dispatching',
        'done',
        'declined',
        'failed',
        'unconfirmed',
      ],
    }).notNull(),
    error: text('error'),
    createdAt: timestamp('created_at'),
  },
  (t) => [index('orchestrator_git_job_state_idx').on(t.state, t.id)],
);

export const orchestratorTurns = sqliteTable(
  'orchestrator_turns',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sessionId: integer('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    promptId: text('prompt_id').notNull(),
    delivery: text('delivery', { mode: 'json' }).$type<{
      leadId: number;
      messageId?: number;
      wakeId?: string;
      postId?: number;
      /** Public reply to messageId in the same lane, recorded at settlement. */
      resultMessageId?: number;
      milestone?: string;
      /** Replaceable, explicitly addressed checkpoint. Never a fallback final. */
      publicProgress?: { text: string; updatedAt: string };
      syncingAt?: string;
      completed?: boolean;
    }>(),
    cards: text('cards', { mode: 'json' })
      .$type<
        Pick<
          SessionChatRecord,
          'leadUpdate' | 'leadPlan' | 'leadGoal' | 'leadDecisionIds' | 'leadHandoff' | 'leadContinuation'
        >
      >()
      .notNull(),
  },
  (t) => [
    uniqueIndex('orchestrator_turn_prompt_idx').on(t.sessionId, t.promptId),
    index('orchestrator_latest_turn_idx').on(t.sessionId, t.id),
  ],
);

export const orchestratorActivity = sqliteTable(
  'orchestrator_activity',
  {
    sessionId: integer('session_id')
      .primaryKey()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    orchestratorId: integer('orchestrator_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    entryId: integer('entry_id')
      .notNull()
      .references(() => orchestratorPlanEntries.id, { onDelete: 'cascade' }),
    ownershipVersion: integer('ownership_version').notNull(),
    pendingKey: text('pending_key'),
    pendingSince: text('pending_since'),
    lastReportAt: text('last_report_at'),
    turnReport: text('turn_report'),
    quietSinceMs: integer('quiet_since_ms'),
    longCommand: text('long_command', { mode: 'json' }).$type<{
      command: string;
      startedAt: string;
    }>(),
  },
  (t) => [
    index('orchestrator_activity_entry_idx').on(t.entryId),
    index('orchestrator_activity_pending_idx').on(t.pendingSince),
  ],
);
export const orchestratorMessages = sqliteTable(
  'orchestrator_messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    key: text('key').notNull().unique(),
    fingerprint: text('fingerprint').notNull(),
    orchestratorId: integer('orchestrator_id')
      .notNull()
      .references(() => orchestrators.id, { onDelete: 'cascade' }),
    taskId: integer('task_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    sessionId: integer('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    ownershipVersion: integer('ownership_version').notNull(),
    text: text('text').notNull(),
    state: text('state', {
      enum: ['pending', 'dispatching', 'sent', 'unconfirmed', 'dropped'],
    })
      .notNull()
      .default('pending'),
  },
  (t) => [
    index('orchestrator_message_queue_idx').on(t.sessionId, t.state, t.id),
    index('orchestrator_message_task_idx').on(t.taskId, t.state),
  ],
);

export const orchestratorReceipts = sqliteTable('orchestrator_receipts', {
  key: text('key').primaryKey(),
  fingerprint: text('fingerprint').notNull(),
  result: text('result', { mode: 'json' }).$type<unknown>().notNull(),
  createdAt: timestamp('created_at'),
});
