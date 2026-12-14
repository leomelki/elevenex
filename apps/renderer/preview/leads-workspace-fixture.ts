import { Injectable } from '@angular/core';
import { LEAD_HOST_PROVIDERS, taskArtefactMarkdownLink, type BackendResult, type LeadInput, type LeadOperation, type LeadResult, type SessionChatItem, type WorkspaceSession, type WorkspaceTask } from '@elevenex/shared';
import { ConnectedWorkspaceFixture } from './connected-workspace-fixture';
import { previewChatState } from './session-chat-fixture';
import { leadPanelToolsFixture } from './lead-panel-tools.fixture';
import { LeadFeedFixture } from './lead-feed-fixture';

type Summary = LeadResult<'leadsGet'>;
type Entry = Summary['entries'][number];
type Decision = LeadResult<'decisionsGet'>;
type Brief = LeadResult<'briefsGet'>;
type Handler<K extends LeadOperation> = (scope: string, input: LeadInput<K>) => Promise<BackendResult<LeadResult<K>>>;

const stamp = '2026-12-07T09:00:00.000Z';
const ago = (minutes: number) => new Date(Date.parse(stamp) - minutes * 60_000).toISOString();
const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const missing = <T>(message: string): BackendResult<T> => ({ ok: false, error: { code: 'http', status: 404, message } });

/** Lead checkout workspaces and lead sessions sit outside the task list, as `lead_checkout` rows do. */
const CHECKOUT_TASK = 90;
const LEAD_SESSION = 901;
const leadModels = [
  { id: 'gpt-6', label: 'GPT-6', reasoningEfforts: ['medium', 'high'], supportsFastMode: true },
  { id: 'gpt-6-mini', label: 'GPT-6 Mini', reasoningEfforts: ['medium', 'high'], supportsFastMode: false },
] as const;

/**
 * Isolated platform data for the production Leads workspace: the connected
 * workspace fixture plus the named lead bridge methods and the engine's
 * `leads` capability. Preview-only; never shipped and never reaches a backend.
 * It records what the renderer sent so scenarios can assert exact choices.
 */
@Injectable()
export class LeadsWorkspaceFixture extends ConnectedWorkspaceFixture {
  feed = new LeadFeedFixture(true, () => this.bump());
  seedThreads(sideAvailable = true): void {
    this.feed = new LeadFeedFixture(sideAvailable, () => this.bump());
    this.leads = this.leads.map(lead => ({ ...lead, threadedMessages: true }));
    this.bump();
  }
  leadMessages: Handler<'leadMessages'> = (_scope, input) => this.feed.page(input);
  leadSendMessage: Handler<'leadSendMessage'> = (_scope, input) => this.feed.send(input);
  leadMarkRead: Handler<'leadMarkRead'> = (_scope, input) => this.feed.mark(input);

  readonly sentAnswers: LeadInput<'decisionsAnswer'>[] = [];
  readonly sentLeadCreates: LeadInput<'leadsCreate'>[] = [];
  readonly sentTaskStarts: LeadInput<'tasksCreateWithSession'>[] = [];
  readonly sentReleases: LeadInput<'leadsReleaseTask'>[] = [];
  readonly sentMessages: LeadInput<'leadsMessageAgent'>[] = [];
  readonly sentConversations: LeadInput<'leadsNewConversation'>[] = [];
  private nextConversation = 5000;
  private leadsRevision = 1;
  protected leads: Summary[] = [];
  protected decisions: Decision[] = [];
  private readonly briefs = new Map<number, Brief>();
  /** Fail the next lead start once, to exercise WorkStart's error and Retry. */
  private failNextLeadStart = false;
  private holdNextLeadStartup = false;

  constructor() {
    super();
    // Advertise the engine's `leads` capability on top of the connected workspace's revision.
    const base = this.workspaceRevision;
    this.workspaceRevision = async (after = 0) => {
      const revision = await base(after);
      return revision.ok ? ok({ ...revision.value, leads: true as const, leadsRevision: this.leadsRevision }) : revision;
    };
    this.seedLeads();
  }

  /** Same title and entry key, different machine-scoped task and project. */
  seedProjectSwitch(): void {
    const source = this.leads.find(lead => lead.id === 7)!;
    this.leads.push({ ...source, id: 87, projectId: 2, repoId: 2, sessionId: 987, checkoutWorkspaceId: 9870,
      goal: 'Review keyboard access in checkout.', goalState: 'working', entries: [
        entryOf({ id: 87, entryKey: 'retries', position: 0, title: 'Improve checkout accessibility',
          taskId: 13, agentSessionId: 104, ownershipVersion: 1, stage: 'working', branch: 'feat/checkout-focus' }),
      ] });
    this.taskRows = this.taskRows.map(task => task.id === 13 ? { ...task, ownerOrchestratorId: 87, ownershipVersion: 1 } : task);
    this.chat.seed(987, { items: [
      item('store-goal', 'user', 'Review keyboard access in checkout.', 3),
      item('store-reply', 'assistant', 'The checkout keyboard review is underway.', 1),
    ], state: leadChatState() });
    this.bump();
  }

  /** A long turn with an inline image, a native agent reply and another long turn below it. */
  seedLongReply(): void {
    const progress: SessionChatItem[] = Array.from({ length: 42 }, (_, i) => ({
      ...item('progress-' + i, 'assistant', 'Checking the payment flow in environment ' + (i + 1) + '.', 50 - i),
      assistantPhase: 'commentary',
    }));
    const link = taskArtefactMarkdownLink({ taskId: 21, id: 'retry-results', revision: 1 }, 'Retry validation');
    this.chat.seed(LEAD_SESSION, { state: leadChatState(), items: [
      item('long', 'user', 'Check the retry flow and share the results.', 54),
      ...progress,
      { ...item('chart', 'tool_result', 'Private tool payload', 7), toolId: 'earlier-call',
        media: [{ id: '0', path: 'report.png', caption: 'Checkout validation', inline: true }] },
      { ...item('agent-result', 'system', 'Review finished\n\nThe reviewer confirmed the duplicate charge fix.', 6),
        notice: { kind: 'agent', title: 'Review finished', tone: 'success', inbound: { name: 'Checkout review', delivery: 'completed' } } },
      { ...item('long-final', 'assistant', 'The **retry checks passed**. See [check details](https://example.test/validation).\n\n' + link, 5), assistantPhase: 'final' },
      item('follow-up', 'user', 'What about the storefront?', 3),
      { ...item('follow-up-answer', 'assistant', 'The storefront review is next.\n\n' +
        Array.from({ length: 20 }, (_, i) => 'Scenario ' + (i + 1) + ' checks the keyboard path from cart to confirmation.').join('\n\n'), 2),
        assistantPhase: 'final' },
    ] });
    this.bump();
  }

  seedPanelTools(): void {
    Object.assign(this, leadPanelToolsFixture());
    // This checkout lives on the next sidebar page. Search and direct task reads use the complete catalogue.
    const laterTask: WorkspaceTask = { id: 6800, name: 'Index archived invoices', projectId: 1, repoId: 1,
      branchName: 'feat/archive-invoice-index', stage: 'active', state: 'ready', archivedAt: null, updatedAt: ago(480) };
    this.taskRows = [...this.taskRows, laterTask];
    const tasks = this.workspaceTasks;
    this.workspaceTasks = async (scope, query) => {
      const result = await tasks(scope, query);
      if (!result.ok || !result.value.items.some(task => task.id === laterTask.id)) return result;
      const next = query.cursor === 'older-panel-task';
      return ok({ items: result.value.items.filter(task => (task.id === laterTask.id) === next), nextCursor: next ? null : 'older-panel-task' });
    };
    const original = this.workspaceRevision;
    this.workspaceRevision = async (after = 0) => {
      const result = await original(after);
      return result.ok ? ok({ ...result.value, taskApps: true as const, taskArtefacts: true as const }) : result;
    };
    this.leads = this.leads.map(lead => lead.id !== 7 ? lead : { ...lead, entries: lead.entries.map(entry => entry.taskId === 23
      ? { ...entry, stage: 'ready', lastReport: 'The card and 3DS challenge tests pass.', pr: { number: 1932, state: 'open', checks: 'passed', url: 'https://example.invalid/pr/1932' } } : entry) });
    this.seedGoalTranscript(this.leads.find(lead => lead.id === 7)!.entries, true);
    this.decisions = [...this.decisions, { ...this.decisions[0]!, id: 32, taskId: 21, entryId: 1, sourceSessionId: 211, briefId: null,
      kind: 'approval', question: 'Merge #1931 into main?', approvalAction: { action: 'merge', target: '#1931 into main', summary: '3 files · checks passed' },
      options: [{ label: 'Merge #1931' }, { label: 'Decline' }] }];
    this.bump();
  }

  /**
   * A busy project for sidebar density checks (`?scale=1`): ten open leads, one
   * with a long plan, a dozen of your own tasks and several open asks.
   */
  seedScale(): void {
    const titles = ['Make the Payments repository build in under a minute', 'Remove every legacy feature flag', 'Ship Apple Pay in Storefront checkout', 'Move webhooks to the new queue', 'Fix flaky settlement tests', 'Triage this week’s Sentry crashes', 'Document the public refunds API', 'Split the monolith’s billing module', 'Rotate every service credential'];
    const states: Summary['goalState'][] = ['working', 'working', 'waiting_on_you', 'ready_for_review', 'working', 'planning', 'working', 'paused', 'working'];
    const upgradeTasks: WorkspaceTask[] = Array.from({ length: 5 }, (_, index) => ({
      id: 41 + index, projectId: 1, repoId: 1, name: ['Bump the Angular packages', 'Migrate the control flow', 'Replace zone-dependent tests', 'Update the router guards', 'Adopt signal inputs'][index]!,
      branchName: `chore/angular-22-${index + 1}`, stage: 'active', state: 'ready', archivedAt: null, updatedAt: stamp, ownerOrchestratorId: 8, ownershipVersion: 1,
    }));
    const ownTasks: WorkspaceTask[] = Array.from({ length: 12 }, (_, index) => ({
      id: 61 + index, projectId: 1, repoId: 1, name: ['Investigate slow refund lookups', 'Add audit log export', 'Tidy the currency formatter', 'Cache exchange rates', 'Upgrade the Stripe SDK', 'Fix the receipt PDF layout', 'Add dispute webhooks', 'Profile the ledger queries', 'Rename the payout states', 'Remove the old admin panel', 'Write the incident runbook', 'Reduce Docker image size'][index]!,
      branchName: `work/task-${index + 1}`, stage: 'active', state: 'ready', archivedAt: null, updatedAt: ago(index * 30),
    }));
    const statuses: WorkspaceSession['status'][] = ['running', 'idle', 'waiting', 'idle', 'review', 'idle', 'running', 'idle', 'waiting', 'idle', 'idle', 'idle'];
    const sessions: WorkspaceSession[] = [
      ...upgradeTasks.map((task, index): WorkspaceSession => ({ id: 4100 + index, taskId: task.id, repoId: 1, name: task.name, provider: 'claude', status: index === 1 ? 'waiting' : index < 3 ? 'running' : 'idle', updatedAt: stamp })),
      ...ownTasks.flatMap((task, index): WorkspaceSession[] => Array.from({ length: 1 + (index % 3) }, (_, at) => ({
        id: 6100 + index * 10 + at, taskId: task.id, repoId: 1, name: at ? `Follow-up ${at}` : task.name, provider: at % 2 ? 'codex' : 'claude',
        status: at ? 'idle' : statuses[index]!, updatedAt: ago(index * 30 + at),
      }))),
    ];
    this.taskRows = [...this.taskRows, ...upgradeTasks, ...ownTasks];
    this.sessionRows = [...this.sessionRows, ...sessions];
    const plan: Entry[] = [
      ...upgradeTasks.map((task, index) => entryOf({ id: 80 + index, entryKey: `ng-${index}`, position: index, title: task.name, taskId: task.id, agentSessionId: 4100 + index, stage: index === 0 ? 'merged' : index === 4 ? 'ready' : 'working', branch: task.branchName })),
      ...['Update the SSR adapter', 'Remove zone.js', 'Verify bundle budgets', 'Refresh the docs'].map((title, index) => entryOf({ id: 90 + index, entryKey: `ng-plan-${index}`, position: 5 + index, title, stage: 'planned', after: index ? [`ng-plan-${index - 1}`] : ['ng-1'] })),
    ];
    const base = this.leads[0]!;
    const extra: Summary[] = titles.map((title, index) => ({
      ...base, id: 8 + index, title, goal: title, goalState: states[index]!, state: states[index] === 'paused' ? 'paused' : 'active', sessionId: LEAD_SESSION + 8 + index,
      thinking: index === 0, entries: index === 0 ? plan : [], unread: index === 3, createdAt: ago(40 - index), version: 1,
    }));
    this.leads = [...this.leads.filter(lead => lead.state !== 'closed'), ...extra, ...this.leads.filter(lead => lead.state === 'closed')];
    for (const lead of extra) this.chat.seed(lead.sessionId!, { items: [item(`goal-${lead.id}`, 'user', lead.goal, 40)], state: leadChatState() });
    this.bump();
  }

  failLeadStartOnce(): void { this.failNextLeadStart = true; }
  holdLeadStartup(): void { this.holdNextLeadStartup = true; }

  /** Seed the original walkthrough and optionally show follow-up work on the same lead. */
  seedGoalCompletion(followUp: boolean): void {
    const original = this.leads[0]!;
    const entries = original.entries.slice(0, 3).map(entry => ({
      ...entry, stage: 'merged' as const, ...(entry.pr ? { pr: { ...entry.pr, state: 'merged' } } : {}),
    }));
    this.sessionRows = this.sessionRows.map(session => entries.some(entry => entry.agentSessionId === session.id)
      ? { ...session, status: 'idle' } : session);
    const docs = original.entries[3]!;
    if (followUp) {
      this.taskRows = [...this.taskRows, {
        id: 24, projectId: original.projectId, repoId: original.repoId, name: docs.title, branchName: 'docs/checkout-retries',
        stage: 'active', state: 'ready', archivedAt: null, updatedAt: stamp, ownerOrchestratorId: original.id, ownershipVersion: 1,
      }];
      this.sessionRows = [...this.sessionRows, {
        id: 241, taskId: 24, repoId: original.repoId, name: docs.title, provider: 'claude', status: 'running', updatedAt: stamp,
      }];
    }
    this.leads = [{
      ...original, goalState: 'working', goalCompletedAt: ago(5), version: original.version + 1,
      entries: followUp ? [...entries, { ...docs, stage: 'working', taskId: 24, agentSessionId: 241, ownershipVersion: 1, branch: 'docs/checkout-retries' }] : entries,
    }, ...this.leads.slice(1)];
    this.decisions = this.decisions.filter(decision => decision.leadId !== original.id);
    this.chat.seed(LEAD_SESSION, {
      state: leadChatState(),
      items: [
        { ...item('goal', 'user', original.goal, 52), leadGoal: { state: 'done', tasks: 3, merged: 3, decisions: 1, durationSec: 2820 } },
        item('walkthrough', 'assistant', 'All three tasks are merged. **Payment retries now reuse the original charge key**, the legacy coupon flow is removed, and the checkout tests cover gateway timeouts without duplicate charges.', 5),
        ...(followUp ? [
          item('follow-up', 'user', 'Can you document the retry behavior for integrators?', 1),
          item('follow-up-reply', 'assistant', 'The documentation task is underway. I’ll report back when it is ready for review.', 0),
        ] : []),
      ],
    });
    this.bump();
  }

  advanceLeadStartup(stage: Summary['startup'] | 'failed'): void {
    const id = this.leads.at(-1)?.id;
    this.leads = this.leads.map(lead => lead.id !== id ? lead : {
      ...lead,
      sessionId: stage === undefined || stage === 'sending_goal' ? LEAD_SESSION + lead.id : null,
      startup: stage === 'failed' ? undefined : stage,
      health: stage === 'failed' ? 'failed' : 'ok',
      error: stage === 'failed' ? 'Could not start the Codex conversation.' : null,
      version: lead.version + 1,
    });
    this.bump();
  }

  workStartAgentCatalog: Handler<'workStartAgentCatalog'> = async (_scope, input) => {
    const provider = input.provider ?? 'claude';
    const models = provider === 'claude'
      ? [
          { id: 'sonnet', label: 'Sonnet', reasoningEfforts: ['medium', 'high'], supportsFastMode: false },
          { id: 'opus', label: 'Opus', reasoningEfforts: ['high', 'max'], supportsFastMode: true },
        ]
      : provider === 'codex' ? leadModels
        : [{ id: 'default', label: 'Default model', reasoningEfforts: ['medium'], supportsFastMode: false }];
    return ok({
      provider, models, model: models[0]!.id, reasoning: 'medium', fast: false,
      reasoningAvailable: true, fastAvailable: provider === 'claude' || provider === 'codex', leadSettings: true,
      leadProviders: LEAD_HOST_PROVIDERS, error: null,
    });
  };

  /** Publish a lead change through the revision wait, as the engine does. */
  protected bump(): void {
    this.leadsRevision++;
    this.revisionWaitEnabled = true;
    this.navigationRevision++;
  }

  protected summary(lead: Summary): Summary {
    const entries = lead.entries;
    const open = this.decisions.filter(item => item.leadId === lead.id && item.state === 'open').length;
    const working = entries.filter(entry => entry.stage === 'working' || entry.stage === 'starting').length;
    const ready = entries.filter(entry => entry.stage === 'ready').length;
    const done = entries.filter(entry => entry.stage === 'merged' || entry.stage === 'closed').length;
    const caption = lead.health === 'failed' ? 'Stopped responding · Retry'
      : lead.goalCompletedAt ? ['Goal complete', working && `${working} working`].filter(Boolean).join(' · ')
      : lead.goalState === 'planning' ? lead.startup ? 'Starting lead' : 'Planning the work'
      : [open && `${open} ${open === 1 ? 'decision' : 'decisions'}`, working && `${working} working`, ready && `${ready} ready for review`].filter(Boolean).join(' · ') || 'Watching its tasks';
    return { ...lead, startupPending: !!lead.startup, openDecisions: open, working, ready, done, total: entries.filter(entry => entry.stage !== 'released').length, caption };
  }

  /**
   * Open leads in start order, or closed leads newest-closed first, in bounded
   * pages with an offset cursor, as the engine pages them.
   */
  leadsList: Handler<'leadsList'> = async (_scope, input) => {
    const closed = input.state === 'closed', limit = input.limit ?? 24, start = Number(input.cursor ?? 0);
    const matches = this.leads.filter(lead => (lead.state === 'closed') === closed && (!input.projectId || lead.projectId === input.projectId));
    if (closed) matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const items = matches.slice(start, start + limit).map(lead => this.summary(lead));
    return ok({ items, nextCursor: start + limit < matches.length ? String(start + limit) : null });
  };
  leadsGet: Handler<'leadsGet'> = async (_scope, id) => {
    const lead = this.leads.find(item => item.id === id);
    return lead ? ok(this.summary(lead)) : missing('This lead no longer exists.');
  };
  leadsCreate: Handler<'leadsCreate'> = async (_scope, input) => {
    this.sentLeadCreates.push(input);
    if (this.failNextLeadStart) {
      this.failNextLeadStart = false;
      return { ok: false, error: { code: 'http', status: 503, message: 'The engine is restarting. Try again in a moment.' } };
    }
    const existing = this.leads.find(lead => lead.title === titleFrom(input.goal));
    if (existing) return ok(this.summary(existing));
    const id = Math.max(...this.leads.map(lead => lead.id)) + 1;
    const sessionId = LEAD_SESSION + id;
    const hold = this.holdNextLeadStartup;
    this.holdNextLeadStartup = false;
    const lead: Summary = {
      ...this.leads[0]!, id, projectId: input.projectId, repoId: input.repoId, title: titleFrom(input.goal), goal: input.goal, autonomy: input.autonomy,
      sessionId: hold ? null : sessionId, ...(hold ? { startup: 'starting_agent' as const } : {}),
      goalState: 'planning', goalCompletedAt: undefined, thinking: true, entries: [], openDecisions: 0, working: 0, ready: 0, done: 0, total: 0, unread: false,
      rulesCount: 0, spendUsd: 0, version: 1, createdAt: stamp, updatedAt: stamp, taskPreset: input.taskPreset, leadAgent: input.leadAgent,
    };
    this.leads = [...this.leads, lead];
    this.chat.seed(sessionId, { items: [item(`goal-${id}`, 'user', input.goal, 1)], state: leadChatState(input.leadAgent) });
    this.bump();
    return ok(this.summary(lead));
  };
  leadsUpdate: Handler<'leadsUpdate'> = async (_scope, input) => this.edit(input.leadId, input.expectedVersion, lead => ({
    ...lead, ...(input.title ? { title: input.title } : {}), ...(input.autonomy ? { autonomy: input.autonomy } : {}),
    ...(input.taskLimit ? { taskLimit: input.taskLimit } : {}),
  }));
  leadsPause: Handler<'leadsPause'> = async (_scope, input) => this.edit(input.leadId, input.expectedVersion, lead => ({ ...lead, state: 'paused', goalState: 'paused' }));
  leadsResume: Handler<'leadsResume'> = async (_scope, input) => this.edit(input.leadId, input.expectedVersion, lead => ({ ...lead, state: 'active', goalState: 'working' }));
  leadsRetry: Handler<'leadsRetry'> = async (_scope, input) => this.edit(input.leadId, input.expectedVersion, lead => ({
    ...lead, health: 'ok', error: null, ...(lead.sessionId === null ? { startup: 'starting_agent' as const } : {}),
  }));
  /** The new conversation starts briefly, then opens with the hand-over and a mention of the earlier one. */
  leadsNewConversation: Handler<'leadsNewConversation'> = async (_scope, input) => {
    this.sentConversations.push(input);
    const previous = this.leads.find(lead => lead.id === input.leadId)?.sessionId ?? null, sessionId = this.nextConversation++;
    const result = await this.edit(input.leadId, input.expectedVersion, lead => ({
      ...lead, sessionId, leadAgent: input.leadAgent, startup: 'starting_agent', continuing: true, health: 'ok', error: null,
    }));
    if (!result.ok) return result;
    // The engine marks the hand-over turn; chat shows a divider and the note instead of its text.
    const handover = { ...item(`handover-${sessionId}`, 'user', 'Continue leading this goal in a new conversation.', 0),
      ...(previous ? { leadContinuation: { fromSessionId: previous, ...(input.note ? { note: input.note } : {}) } } : {}) };
    const reply = { ...item(`handover-reply-${sessionId}`, 'assistant', 'I read the board: 2 tasks are working and one decision waits on you. Carrying on from there.', 0) };
    this.chat.seed(sessionId, { items: [handover, reply], state: leadChatState(input.leadAgent) });
    setTimeout(() => {
      this.leads = this.leads.map(lead => lead.id === input.leadId && lead.sessionId === sessionId
        ? { ...lead, startup: undefined, continuing: undefined, version: lead.version + 1 } : lead);
      this.bump();
    }, 1500);
    return result;
  };
  leadsPreviewClose: Handler<'leadsPreviewClose'> = async (_scope, id) => {
    const lead = this.leads.find(item => item.id === id);
    return lead ? ok({ leadId: id, version: lead.version, openTasks: lead.entries.filter(entry => entry.taskId && entry.stage === 'working').length, running: 1, openDecisions: 1 }) : missing('Lead not found.');
  };
  /** Closing keeps the chat and session IDs; the lead moves to Closed history as the newest entry. */
  leadsClose: Handler<'leadsClose'> = async (_scope, input) => {
    const result = await this.edit(input.leadId, input.expectedVersion, lead => ({ ...lead, state: 'closed', goalState: 'closed', thinking: false }));
    if (result.ok) this.leads = this.leads.map(lead => lead.id === input.leadId ? { ...lead, updatedAt: new Date().toISOString() } : lead);
    return result.ok ? ok(this.summary(this.leads.find(lead => lead.id === input.leadId)!)) : result;
  };
  leadsAdoptTask: Handler<'leadsAdoptTask'> = async (_scope, input) => this.move(input.taskId, input.expectedOwnershipVersion, input.leadId);
  leadsReleaseTask: Handler<'leadsReleaseTask'> = async (_scope, input) => {
    this.sentReleases.push(input);
    return this.move(input.taskId, input.expectedOwnershipVersion, null);
  };
  leadsMessageAgent: Handler<'leadsMessageAgent'> = async (_scope, input) => { this.sentMessages.push(input); return ok({ accepted: true }); };
  leadsStopAgent: Handler<'leadsStopAgent'> = async () => ok({ accepted: true });
  leadsRules: Handler<'leadsRules'> = async (_scope, leadId) => ok([{ id: 1, leadId, text: 'Keep a shim for mobile clients older than one release', scope: 'coupon fallbacks in this goal', fromDecisionId: null }]);
  leadsRevokeRule: Handler<'leadsRevokeRule'> = async () => ok({ accepted: true });
  decisionsList: Handler<'decisionsList'> = async (_scope, input) => ok({
    items: this.decisions.filter(item => (item.state === 'open') && (!input.leadId || item.leadId === input.leadId) && (!input.projectId || item.projectId === input.projectId)),
    nextCursor: null,
  });
  decisionsGet: Handler<'decisionsGet'> = async (_scope, id) => {
    const decision = this.decisions.find(item => item.id === id);
    return decision ? ok(decision) : missing('This decision no longer exists.');
  };
  decisionsAnswer: Handler<'decisionsAnswer'> = async (_scope, input) => {
    this.sentAnswers.push(input);
    const decision = this.decisions.find(item => item.id === input.decisionId);
    if (!decision) return missing('This decision no longer exists.');
    if (decision.state !== 'open' || decision.version !== input.expectedVersion) return ok({ status: 'conflict', decision });
    const answered: Decision = { ...decision, state: 'answered', version: decision.version + 1, delivery: 'sent', answeredAt: stamp,
      answer: { choice: input.choice, note: input.note, delegated: input.delegated, remember: input.remember } };
    this.decisions = this.decisions.map(item => item.id === decision.id ? answered : item);
    this.resumeSource(decision.taskId);
    this.bump();
    return ok({ status: 'answered', decision: answered });
  };
  briefsGet: Handler<'briefsGet'> = async (_scope, id) => {
    const brief = this.briefs.get(id);
    return brief ? ok(brief) : missing('Brief not found.');
  };
  tasksCreateWithSession: Handler<'tasksCreateWithSession'> = async (scope, input) => {
    this.sentTaskStarts.push(input);
    const created = await this.workspaceCreateTask(scope, {
      repoId: input.repoId, name: titleFrom(input.prompt), requestId: input.requestId,
      ...(input.branch ? { branchName: input.branch } : {}), ...(input.mode ? { mode: input.mode } : {}), ...(input.base ? { baseRef: input.base } : {}),
    });
    if (!created.ok) return created;
    const session = this.sessionRows.find(row => row.taskId === created.value.id);
    return ok({ taskId: created.value.id, sessionId: session?.id ?? null });
  };

  private async edit(leadId: number, expectedVersion: number, change: (lead: Summary) => Summary): Promise<BackendResult<Summary>> {
    const lead = this.leads.find(item => item.id === leadId);
    if (!lead) return missing('Lead not found.');
    if (lead.version !== expectedVersion) return { ok: false, error: { code: 'http', status: 409, message: 'This lead changed. Showing its current state.' } };
    const next = { ...change(lead), version: lead.version + 1, updatedAt: stamp };
    this.leads = this.leads.map(item => item.id === leadId ? next : item);
    this.bump();
    return ok(this.summary(next));
  }

  private async move(taskId: number, expected: number, leadId: number | null): Promise<BackendResult<LeadResult<'leadsReleaseTask'>>> {
    const task = this.taskRows.find(row => row.id === taskId);
    if (!task) return missing('Task not found.');
    if ((task.ownershipVersion ?? 0) !== expected) return { ok: false, error: { code: 'http', status: 409, message: 'ownership_changed' } };
    const ownershipVersion = expected + 1;
    const previous = task.ownerOrchestratorId ?? null;
    this.taskRows = this.taskRows.map(row => row.id === taskId ? { ...row, ownerOrchestratorId: leadId, ownershipVersion } : row);
    const withdrawn = leadId === null ? this.decisions.filter(item => item.taskId === taskId && item.state === 'open').length : 0;
    if (leadId === null) this.decisions = this.decisions.map(item => item.taskId === taskId && item.state === 'open' ? { ...item, state: 'withdrawn', withdrawReason: 'You took the task over.', version: item.version + 1 } : item);
    this.leads = this.leads.map(lead => {
      if (lead.id === previous && leadId === null) return { ...lead, entries: lead.entries.map(entry => entry.taskId === taskId ? { ...entry, stage: 'released', ownershipVersion } : entry) };
      if (lead.id === leadId) {
        const existing = lead.entries.find(entry => entry.taskId === taskId);
        const entries = existing ? lead.entries.map(entry => entry === existing ? { ...entry, stage: 'working' as const, ownershipVersion } : entry)
          : [...lead.entries, entryOf({ id: 500 + taskId, entryKey: `adopted-${taskId}`, position: lead.entries.length, title: task.name, origin: 'adopted', taskId, ownershipVersion, stage: 'working', branch: task.branchName })];
        return { ...lead, entries };
      }
      return lead;
    });
    this.bump();
    return ok({ taskId, ownerOrchestratorId: leadId, ownershipVersion, withdrawnDecisions: withdrawn, droppedQueuedMessages: leadId === null ? 1 : 0 });
  }

  /** An answered question lets its source session work again. */
  private resumeSource(taskId: number | null): void {
    if (taskId === null) return;
    this.sessionRows = this.sessionRows.map(row => row.taskId === taskId && row.status === 'waiting' ? { ...row, status: 'running' } : row);
  }

  private seedLeads(): void {
    const ledTasks: WorkspaceTask[] = [
      { id: 21, projectId: 1, repoId: 1, name: 'Idempotent payment retries', branchName: 'fix/idempotent-retries-lead', stage: 'active', state: 'ready', archivedAt: null, updatedAt: stamp, ownerOrchestratorId: 7, ownershipVersion: 1 },
      { id: 22, projectId: 1, repoId: 1, name: 'Remove legacy coupon flow', branchName: 'chore/remove-coupons-v1', stage: 'active', state: 'ready', archivedAt: null, updatedAt: stamp, ownerOrchestratorId: 7, ownershipVersion: 1 },
      { id: 23, projectId: 1, repoId: 1, name: 'E2E checkout tests', branchName: 'test/checkout-e2e', stage: 'active', state: 'ready', archivedAt: null, updatedAt: stamp, ownerOrchestratorId: 7, ownershipVersion: 1 },
    ];
    const ledSessions: WorkspaceSession[] = [
      { id: 211, taskId: 21, repoId: 1, name: 'Idempotency keys on every charge', provider: 'claude', status: 'idle', updatedAt: stamp },
      { id: 221, taskId: 22, repoId: 1, name: 'Delete the v1 coupon path', provider: 'codex', status: 'waiting', updatedAt: stamp },
      { id: 231, taskId: 23, repoId: 1, name: 'Write the 3DS challenge spec', provider: 'claude', status: 'running', updatedAt: stamp },
    ];
    this.taskRows = [...this.taskRows, ...ledTasks];
    this.sessionRows = [...this.sessionRows, ...ledSessions];
    const entries: Entry[] = [
      entryOf({ id: 1, entryKey: 'retries', position: 0, title: 'Idempotent payment retries', brief: 'One idempotency key per charge; prove retries never bill twice.', taskId: 21, agentSessionId: 211, stage: 'ready', pr: { number: 1931, url: 'https://example.invalid/pr/1931', state: 'open' }, lastReport: 'Idempotency keys on every charge; 200/200 retry runs pass.', branch: 'fix/idempotent-retries-lead' }),
      entryOf({ id: 2, entryKey: 'coupons', position: 1, title: 'Remove legacy coupon flow', brief: 'Delete the v1 coupon code path; keep mobile working.', taskId: 22, agentSessionId: 221, stage: 'working', lastReport: 'Keep /v1/coupons for mobile 3.2?', branch: 'chore/remove-coupons-v1' }),
      entryOf({ id: 3, entryKey: 'e2e', position: 2, title: 'E2E checkout tests', brief: 'Cover card, 3DS challenge and retry paths end to end.', taskId: 23, agentSessionId: 231, stage: 'working', lastReport: 'Writing the 3DS challenge spec', branch: 'test/checkout-e2e' }),
      entryOf({ id: 4, entryKey: 'docs', position: 3, title: 'Update payments docs', brief: 'Document retries and the coupon change for integrators.', stage: 'planned', after: ['retries', 'coupons'], base: 'after_merge' }),
    ];
    this.leads = [{
      id: 7, projectId: 1, repoId: 1, title: 'Checkout revamp', autonomy: 'auto', sessionId: LEAD_SESSION, checkoutWorkspaceId: CHECKOUT_TASK,
      state: 'active', health: 'ok', goalState: 'waiting_on_you', thinking: false, pendingUpdates: 0, openDecisions: 0, working: 0, ready: 0, done: 0, total: 0,
      unread: false, caption: '', version: 3, createdAt: ago(52), updatedAt: stamp, goal: 'Make checkout retries safe and drop the legacy coupon flow.',
      entries, taskLimit: 6, taskPreset: { provider: 'claude', model: 'sonnet' }, leadAgent: { provider: 'codex', model: 'gpt-5' },
      checkoutRef: null, checkoutCommit: null, checkoutRefreshedAt: null, budgetUsd: null, spendUsd: 4.2, rulesCount: 1, error: null,
      newConversation: true,
    }];
    this.briefs.set(41, {
      id: 41, leadId: 7, title: 'Who still calls /v1/coupons', version: 1, source: 'From 2 sessions · 40 s read',
      summary: 'Removing the legacy flow deletes `/v1/coupons`. Mobile **3.2** still calls it for about **12%** of checkouts; 3.3 and later use `/v2/coupons`.',
      evidence: [{ kind: 'metric', label: 'coupon_v1_calls', detail: '18.4k in 7 days' }, { kind: 'file', label: 'payments/coupons/v1.ts' }],
    });
    // Older closed goals: more than one page, some closed before their conversation started.
    const history: Summary[] = Array.from({ length: 26 }, (_, index) => ({
      ...this.leads[0]!, id: 100 + index, title: `Earlier goal ${index + 1}`, goal: `Earlier goal ${index + 1}`, state: 'closed', goalState: 'closed',
      sessionId: null, checkoutWorkspaceId: null, entries: [], rulesCount: 0, spendUsd: null, version: 1,
      createdAt: ago(60 * 24 * (index + 3)), updatedAt: ago(60 * 24 * (index + 2)),
    }));
    this.leads = [...this.leads, ...history];
    this.decisions = [{
      id: 31, leadId: 7, leadTitle: 'Checkout revamp', projectId: 1, entryId: 2, taskId: 22, sourceSessionId: 221, kind: 'question',
      question: 'Keep /v1/coupons for mobile 3.2?', state: 'open', briefId: 41, version: 1, escalatedBy: 'lead', withdrawReason: null, answer: null,
      delivery: 'pending', createdAt: ago(4), answeredAt: null,
      options: [
        { label: 'Keep it behind a shim', detail: 'A 40-line shim maps v1 to v2; the endpoint goes after 15 January.', suggested: true },
        { label: 'Remove it now', detail: '3.2 users see “Coupon not valid” until they update.' },
      ],
    }];
    this.seedGoalTranscript(entries);
  }

  private seedGoalTranscript(entries: readonly Entry[], tools = false): void {
    const task = tools ? entries.find(row => row.taskId === 21) : null;
    const report = task?.taskId ? '\n\n' + taskArtefactMarkdownLink({ taskId: task.taskId, id: 'retry-results', revision: 1 }, 'Retry validation') : '';
    this.chat.seed(LEAD_SESSION, {
      items: [
        { ...item('goal', 'user', 'Make checkout retries safe and drop the legacy coupon flow.', 52),
          leadPlan: { proposed: false, entries: entries.map(entry => ({ entryKey: entry.entryKey, title: entry.title, brief: entry.brief, after: entry.after, ...(entry.taskId ? { taskId: entry.taskId } : {}) })) } },
        item('plan-reply', 'assistant', 'I split the work by files so the three tasks never collide. Docs start once retries and coupons merge.', 51),
        { ...item('wake-coupons', 'user', '', 4), leadUpdate: { notable: true, events: [{ id: 77, kind: 'asked', entryKey: 'coupons', taskId: 22, sessionId: 221, title: 'Remove legacy coupon flow', summary: 'Mobile 3.2 still calls /v1/coupons. Keep a shim, or remove it?', at: ago(4) }], actions: ['wrote_brief'] },
          ...(task?.taskId ? { leadHandoff: { taskId: task.taskId, ownershipVersion: task.ownershipVersion, taskTitle: task.title,
            tool: 'browser' as const, title: 'Try the retry flow in checkout' } } : {}) },
        item('coupon-reply', 'assistant', tools ? 'Idempotent payment retries is ready to review. Remove legacy coupon flow found one remaining mobile client that needs your decision.' + report : 'Mobile support is a product call, so I brought it to you with a brief.', 4),
      ],
      state: leadChatState(),
    });
  }
}

function leadChatState(agent?: Summary['leadAgent']) {
  return {
    ...previewChatState(), providerLocked: true, models: leadModels,
    model: agent?.model ?? leadModels[0].id, reasoning: agent?.reasoningEffort ?? 'medium', fast: agent?.fastMode ?? false,
  };
}

function titleFrom(text: string): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}

function entryOf(patch: Partial<Entry> & Pick<Entry, 'id' | 'entryKey' | 'position' | 'title' | 'stage'>): Entry {
  return {
    brief: '', doneWhen: '', reportSpec: '', scope: [], after: [], base: 'default', origin: 'planned', taskId: null, agentSessionId: null,
    ownershipVersion: 1, queueReason: null, lastReport: null, branch: null, baseCommit: null, ...patch,
  };
}

function item(id: string, kind: SessionChatItem['kind'], text: string, minutesAgo: number): SessionChatItem {
  return { id, kind, text, toolId: null, toolName: null, toolKind: null, input: '', timestamp: ago(minutesAgo), truncated: false, error: false };
}
