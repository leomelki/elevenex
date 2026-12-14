import type { BackendResult } from './backend-client';
import {
  readLeadMessagesInput, readLeadMessagePage, readLeadSendMessageInput,
  readLeadMessage, readLeadMarkReadInput, readLeadMarkReadResult,
} from './lead-messages';
import { WORKSPACE_BRANCH_REF_LIMIT } from './workspace';
import {
  bool,
  choice,
  integer,
  list,
  money,
  nullable,
  optional,
  record,
  string,
  type Reader,
  type Value,
} from './lead-contract-values';

const id = integer(1),
  count = integer(0),
  title = string(200, 1),
  requestId = string(128, 1);
const autonomy = choice('ask', 'auto', 'full');
export const LEAD_HOST_PROVIDERS = ['codex', 'claude', 'pi', 'opencode', 'antigravity'] as const;
const hostProvider = choice(...LEAD_HOST_PROVIDERS);
const host = record({
  provider: hostProvider,
  model: optional(string(200, 1)),
  reasoningEffort: optional(string(100, 1)),
  fastMode: optional(bool),
});
export const LEAD_WORKER_PROVIDERS = ['claude', 'codex', 'opencode', 'pi', 'antigravity'] as const;
const workerProvider = choice(...LEAD_WORKER_PROVIDERS);
const agent = record({
  provider: workerProvider,
  model: optional(string(200, 1)),
  reasoningEffort: optional(string(100, 1)),
  fastMode: optional(bool),
});
const pageQuery = {
  limit: optional(integer(1, 100)),
  cursor: optional(string(16, 1)),
  projectId: optional(id),
};
const page = <T>(item: Reader<T>) =>
  record({ items: list(item, 100), nextCursor: nullable(string(16, 1)) });
const summaryFields = {
  id,
  projectId: id,
  repoId: id,
  title,
  autonomy,
  sessionId: nullable(id),
  checkoutWorkspaceId: nullable(id),
  state: choice('active', 'paused', 'done', 'closed'),
  health: choice('ok', 'stuck', 'failed'),
  goalState: choice(
    'planning',
    'working',
    'waiting_on_you',
    'ready_for_review',
    'done',
    'paused',
    'closed',
  ),
  thinking: optional(bool),
  goalCompletedAt: optional(string(64, 1)),
  startupPending: optional(bool),
  pendingUpdates: optional(count),
  openDecisions: count,
  working: count,
  ready: count,
  done: count,
  total: count,
  unread: bool,
  caption: string(300),
  version: count,
  createdAt: string(64),
  updatedAt: string(64),
};
const summary = record(summaryFields);
const entry = record({
  id,
  entryKey: string(80, 1),
  position: count,
  title,
  brief: string(3000),
  doneWhen: string(1500),
  reportSpec: string(1000),
  scope: list(string(256, 1), 20),
  after: list(string(80, 1), 40),
  base: choice('default', 'stacked', 'after_merge'),
  agent: optional(agent),
  origin: choice('planned', 'adopted'),
  taskId: nullable(id),
  agentSessionId: nullable(id),
  ownershipVersion: count,
  stage: choice(
    'planned',
    'queued',
    'starting',
    'working',
    'reported',
    'ready',
    'merged',
    'closed',
    'failed',
    'released',
    'cancelled',
  ),
  pr: optional(
    record({
      number: id,
      url: string(1500),
      state: string(32),
      checks: optional(choice('passed', 'failed', 'pending')),
      review: optional(string(40)),
    }),
  ),
  queueReason: nullable(string(500)),
  lastReport: nullable(string(1500)),
  branch: nullable(string(256)),
  baseCommit: nullable(string(64)),
});
const detail = record({
  ...summaryFields,
  latestPublicUpdate: optional(record({
    messageId: id, rootId: optional(id), text: nullable(string(300)), createdAt: string(64, 1),
  })),
  walkthrough: optional(record({
    briefId: id, summary: string(1200), createdAt: string(64, 1),
  })),
  goal: string(16000, 1),
  entries: list(entry, 40),
  taskLimit: integer(1, 40),
  taskPreset: agent,
  leadAgent: host,
  checkoutRef: nullable(string(300)),
  checkoutCommit: nullable(string(64)),
  checkoutRefreshedAt: nullable(string(64)),
  startup: optional(choice(
    'finding_ref', 'refreshing_ref', 'waiting_for_checkout', 'preparing_checkout',
    'restoring_sessions', 'starting_agent', 'sending_goal',
  )),
  budgetUsd: nullable(money),
  spendUsd: nullable(money),
  rulesCount: count,
  error: nullable(string(1000)),
  /** The engine accepts `leadsNewConversation`. Older engines omit it. */
  newConversation: optional(bool),
  /** This engine supports Lead posts, threads and per-thread read positions. */
  threadedMessages: optional(bool),
  /** While starting, the lead is moving to a new conversation rather than starting its goal. */
  continuing: optional(bool),
});
const option = record({
  label: string(160, 1),
  detail: optional(string(400)),
  suggested: optional(bool),
});
const answerFields = {
  choice: string(300),
  note: string(2000),
  delegated: bool,
  remember: bool,
};
const evidence = record({
  kind: choice('file', 'session', 'metric', 'pr', 'link', 'artefact'),
  label: string(200, 1),
  detail: optional(string(500)),
  target: optional(string(1000)),
});
const brief = record({
  id,
  leadId: id,
  title,
  summary: string(1200),
  evidence: list(evidence, 10),
  source: string(256),
  excerpt: optional(list(string(512), 20)),
  version: count,
});
const decision = record({
  id,
  leadId: id,
  leadTitle: title,
  projectId: id,
  entryId: nullable(id),
  taskId: nullable(id),
  sourceSessionId: nullable(id),
  kind: choice('question', 'approval', 'plan', 'stuck'),
  question: string(300, 1),
  options: list(option, 5),
  approvalAction: optional(
    record({
      action: string(64, 1),
      target: string(512, 1),
      summary: string(512, 1),
    }),
  ),
  state: choice('drafting', 'open', 'answered', 'withdrawn'),
  briefId: nullable(id),
  version: count,
  escalatedBy: choice('lead', 'elevenex'),
  withdrawReason: nullable(string(300)),
  answer: nullable(record(answerFields)),
  delivery: choice('pending', 'sent', 'acted'),
  createdAt: string(64),
  answeredAt: nullable(string(64)),
});
const rule = record({
  id,
  leadId: id,
  text: string(300),
  scope: string(200),
  fromDecisionId: nullable(id),
});
const move = record({
  taskId: id,
  ownerOrchestratorId: nullable(id),
  ownershipVersion: count,
  withdrawnDecisions: count,
  droppedQueuedMessages: count,
});
const ack = record({ accepted: bool });
const edit = { leadId: id, expectedVersion: count, requestId };
const target = { taskId: id, expectedOwnershipVersion: count, requestId };
const create = record({
  projectId: id,
  repoId: id,
  goal: string(16000, 1),
  autonomy,
  taskPreset: agent,
  leadAgent: host,
  requestId,
});
function operation<I, O>(
  input: Reader<I>,
  result: Reader<O>,
  mutation = false,
) {
  return { input, result, mutation };
}

/** Named, scope-bound operations. Each method maps to one fixed main-process route. */
export const leadOperations = {
  leadsList: operation(
    record({ ...pageQuery, state: optional(choice('open', 'closed')) }),
    page(summary),
  ),
  leadsGet: operation(id, detail),
  leadMessages: operation(readLeadMessagesInput, readLeadMessagePage),
  leadSendMessage: operation(readLeadSendMessageInput, readLeadMessage, true),
  leadMarkRead: operation(readLeadMarkReadInput, readLeadMarkReadResult, true),
  leadsCreate: operation(create, summary, true),
  leadsUpdate: operation(
    record({
      ...edit,
      title: optional(title),
      autonomy: optional(autonomy),
      taskLimit: optional(integer(1, 40)),
      budgetUsd: optional(nullable(money)),
    }),
    summary,
    true,
  ),
  leadsPause: operation(record(edit), summary, true),
  leadsResume: operation(record(edit), summary, true),
  leadsRetry: operation(record(edit), summary, true),
  /**
   * Moves the lead to a new conversation, optionally on another harness. The
   * plan, tasks, decisions and rules stay; the first message mentions the
   * earlier conversation, which is archived.
   */
  leadsNewConversation: operation(
    record({ ...edit, leadAgent: host, note: optional(string(4000)) }),
    summary,
    true,
  ),
  leadsPreviewClose: operation(
    id,
    record({
      leadId: id,
      version: count,
      openTasks: count,
      running: count,
      openDecisions: count,
    }),
  ),
  leadsClose: operation(
    record({ ...edit, openTasks: choice('stop', 'release') }),
    summary,
    true,
  ),
  leadsAdoptTask: operation(record({ ...target, leadId: id }), move, true),
  leadsReleaseTask: operation(record(target), move, true),
  leadsMessageAgent: operation(
    record({ ...target, text: string(16000, 1) }),
    ack,
    true,
  ),
  leadsStopAgent: operation(record(target), ack, true),
  leadsRules: operation(id, list(rule, 20)),
  leadsRevokeRule: operation(record({ leadId: id, ruleId: id }), ack, true),
  decisionsList: operation(
    record({ ...pageQuery, leadId: optional(id) }),
    page(decision),
  ),
  decisionsGet: operation(id, decision),
  decisionsAnswer: operation(
    record({
      decisionId: id,
      expectedVersion: count,
      requestId,
      ...answerFields,
    }),
    record({ status: choice('answered', 'conflict'), decision }),
    true,
  ),
  briefsGet: operation(id, brief),
  workStartAgentCatalog: operation(
    record({ provider: optional(workerProvider), refresh: optional(bool) }),
    record({
      provider: workerProvider,
      models: list(record({
        id: string(200, 1), label: string(200),
        reasoningEfforts: list(string(100, 1), 20), supportsFastMode: bool,
      }), 100),
      model: nullable(string(200, 1)),
      reasoning: nullable(string(100, 1)),
      fast: bool,
      reasoningAvailable: bool,
      fastAvailable: bool,
      leadSettings: optional(bool),
      leadProviders: optional(list(hostProvider, LEAD_HOST_PROVIDERS.length)),
      error: nullable(string(300)),
    }),
  ),
  tasksCreateWithSession: operation(
    record({
      projectId: id,
      repoId: id,
      prompt: string(16000, 1),
      branch: optional(string(WORKSPACE_BRANCH_REF_LIMIT, 1)),
      base: optional(string(256, 1)),
      mode: optional(choice('new', 'existing')),
      preset: agent,
      permissions: optional(string(64, 1)),
      requestId,
    }),
    record({ taskId: id, sessionId: nullable(id) }),
    true,
  ),
};
export type LeadOperation = keyof typeof leadOperations;
export type LeadInput<K extends LeadOperation> = Value<
  (typeof leadOperations)[K]['input']
>;
export type LeadResult<K extends LeadOperation> = Value<
  (typeof leadOperations)[K]['result']
>;
export type LeadSummary = Value<typeof summary>;
export type LeadDetail = Value<typeof detail>;
export type LeadPlanEntry = Value<typeof entry>;
export type LeadDecision = Value<typeof decision>;
export type LeadBrief = Value<typeof brief>;
export type LeadRule = Value<typeof rule>;
export type LeadAgentPreset = Value<typeof agent>;
export type LeadAutonomy = Value<typeof autonomy>;
export type LeadOwnershipReceipt = Value<typeof move>;
export type LeadDecisionAnswer = NonNullable<LeadDecision['answer']>;
export type LeadInvokeContracts = {
  [K in LeadOperation as `orchestrators:${K}`]: {
    args: [scopeId: string, input: LeadInput<K>];
    result: BackendResult<LeadResult<K>>;
  };
};
export type LeadBridge = {
  [K in LeadOperation]?: (
    scopeId: string,
    input: LeadInput<K>,
  ) => Promise<BackendResult<LeadResult<K>>>;
};
