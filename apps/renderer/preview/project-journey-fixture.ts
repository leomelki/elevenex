import { readWorkOverviewPage, readWorkOverviewQuery } from '@elevenex/shared';
import type { BackendResult, LeadDetail, SessionChatItem, SessionChatState, WorkOverviewPage, WorkOverviewQuery, WorkOverviewRow, WorkSection, WorkspaceTask } from '@elevenex/shared';
import { LeadsWorkspaceFixture } from './leads-workspace-fixture';
import { journeyMessages, publicReply } from './project-journey-messages';
import { previewChatState } from './session-chat-fixture';

const shippingQuestion = 'Where should guests see the delivery date?';
const walkthrough = 'The full checkout is keyboard accessible. Tab reaches every field in order, and closing the bank challenge returns focus to Pay. All 18 keyboard checks passed.';
const completedReply = '**Late parcels now show the revised date.**\n\nI replayed 36 carrier updates, including delays across midnight. All 36 timelines showed the latest date and kept the original order history.\n\nThe tracking page and dispatch email now agree.';
const backlog = [
  'Bundle the checkout fonts', 'Fix cart totals on mobile', 'Restore saved addresses', 'Highlight the pickup window',
  'Keep order notes on refresh', 'Compress product thumbnails', 'Translate return reasons', 'Share a shopping list',
  'Hide sold-out sizes', 'Sort offers by expiry', 'Print gift receipts', 'Move tax details into the summary',
  'Remember pickup locations', 'Show loyalty points', 'Link the size chart', 'Preserve filters on Back',
  'Check inventory on submit', 'Reorder past purchases', 'Label required fields', 'Display invoice addresses',
  'Preview a gift message', 'Rename loyalty tiers', 'Fix empty cart layout', 'Retain the selected currency',
  'Download return labels', 'Save the delivery window when a customer switches between pickup locations on mobile',
];

// Keep the isolated preview in the same order as the engine before slicing pages.
function priority(row: WorkOverviewRow): number {
  const passive = row.signal === 'attention' && row.destination.kind === 'task' && !row.destination.actionable;
  return passive || row.signal === 'failed' || row.signal === 'stuck' ? 1 : 0;
}

function compareWork(a: WorkOverviewRow, b: WorkOverviewRow): number {
  return (a.at ?? '').localeCompare(b.at ?? '') ||
    Number(a.key.split(':')[1]) - Number(b.key.split(':')[1]) || a.key.localeCompare(b.key);
}

/** The journey runs against the same connected workspace and named methods as /leads-workspace. */
export class ProjectJourneyFixture extends LeadsWorkspaceFixture {
  private readonly now = Date.now();
  private readonly ago = (minutes: number) => new Date(this.now - minutes * 60_000).toISOString();
  private readonly posts = journeyMessages(this.ago);
  readonly taskPages: number[][] = [];
  readonly overviewQueries: WorkOverviewQuery[] = [];
  overviewState: 'ready' | 'empty' | 'error' = 'ready';

  constructor(scene: string) {
    super();
    this.seedPanelTools();
    this.seedProjectSwitch();
    this.seedThreads();
    this.feed.seed(this.posts);
    this.projectRows.push({ id: 3, name: 'Dispatch', appearance: { hue: 'plum', look: 'letters' }, agentInstructions: '' });
    this.taskRows = this.taskRows.filter(task => task.id !== 6800 && task.id !== 12);
    this.sessionRows = this.sessionRows.filter(session => session.id !== 103);
    this.seedWork();
    this.seedConversations();
    if (scene === 'decisions') this.pageDecisions();
    if (scene === 'empty') {
      this.leads = [];
      this.decisions = [];
      this.taskRows = [];
      this.sessionRows = [];
      this.overviewState = 'empty';
    } else if (scene === 'error') this.overviewState = scene;
    const revision = this.workspaceRevision;
    this.workspaceRevision = async (after = 0) => {
      const result = await revision(after);
      return result.ok ? { ok: true, value: { ...result.value, work: true as const } } : result;
    };

    // The full catalogue remains available to direct task reads and search.
    const tasks = this.workspaceTasks;
    this.workspaceTasks = async (scope, query) => {
      const result = await tasks(scope, query);
      if (!result.ok) return result;
      // Deep links ask for the window just below taskId + 1.
      const available = result.value.items.filter(row => !query.cursor || row.id < Number(query.cursor)).sort((a, b) => b.id - a.id);
      const items = available.slice(0, query.limit ?? 20);
      this.taskPages.push(items.map(row => row.id));
      return { ok: true, value: { items, nextCursor: items.length < available.length ? String(items.at(-1)!.id) : null } };
    };
    const projects = this.workspaceProjects;
    this.workspaceProjects = async () => {
      const result = await projects();
      if (!result.ok) return result;
      const decisions = this.decisions.filter(row => row.state === 'open');
      for (const decision of decisions) {
        const project = result.value.items.find(row => row.id === decision.projectId);
        if (project) project.activity.attention++;
      }
      result.value.totalActivity.attention += decisions.length;
      return result;
    };
    const command = this.sessionChatCommand;
    this.sessionChatCommand = async (scope, input) => {
      const result = await command(scope, input);
      if (result.ok && input.sessionId === 4102 && input.action.type === 'answer') {
        this.sessionRows = this.sessionRows.map(row => row.id === input.sessionId ? { ...row, status: 'running', updatedAt: this.ago(0) } : row);
        this.conversation(4102, 'Show a delivery date for guest checkout.', 'I’ll add the date beside the shipping method.', { phase: 'running', canInterrupt: true });
        this.navigationRevision++;
      }
      return result;
    };
    this.bump();
  }

  /** Simulate a store with more open decisions than the sidebar reads. */
  private pageDecisions(): void {
    // Older than every question. This setup failure still belongs after all human asks.
    this.taskRows = this.taskRows.map(row => row.id === 100 ? {
      ...row, state: 'failed', setupIssue: { code: 'other', message: 'The checkout could not be prepared.', canUseSnapshot: false },
    } : row);
    const target = this.decisions.find(row => row.id === 31)!;
    this.decisions = [this.decisions.find(row => row.id === 32)!, ...backlog.slice(0, 25).flatMap((name, i) =>
      ['desktop', 'mobile'].map((device, j) => ({
        ...target, id: 1000 + i * 2 + j, leadId: 87, projectId: 2, leadTitle: 'Keyboard checkout',
        taskId: 13, sourceSessionId: 104, entryId: 87, briefId: null, createdAt: this.ago(7 - i / 5),
        question: name + ' on ' + device + '?', options: [{ label: 'Include' }, { label: 'Defer' }],
      }))), target];
    const list = this.decisionsList;
    this.decisionsList = async (scope, query) => {
      const result = await list(scope, query);
      if (!result.ok) return result;
      const start = Number(query.cursor ?? 0), end = start + (query.limit ?? 50);
      return { ok: true, value: { items: result.value.items.slice(start, end), nextCursor: end < result.value.items.length ? String(end) : null } };
    };
  }

  workspaceWorkOverview = async (_scope: string, input: WorkOverviewQuery): Promise<BackendResult<WorkOverviewPage>> => {
    const query = readWorkOverviewQuery(input);
    this.overviewQueries.push(query);
    if (this.overviewState === 'error') return { ok: false, error: { code: 'transport', message: 'Could not refresh this machine.' } };
    const rows = this.overviewRows(query.includeLeads && this.overviewState !== 'empty');
    const sections: WorkSection[] = query.section ? [query.section] : ['attention', 'results', 'progress', 'recent'];
    const start = Number(query.cursor ?? 0), end = start + (query.limit ?? 12);
    const filter = query.query?.trim().toLowerCase();
    const page = sections.map(section => {
      const matches = rows[section].filter(row =>
        (!query.projectId || row.destination.projectId === query.projectId) &&
        (!filter || [row.title, row.taskName, row.leadTitle, row.projectName, row.repoName].some(value => value?.toLowerCase().includes(filter))));
      return { section, items: matches.slice(start, end), count: matches.length, countExact: true, nextCursor: end < matches.length ? String(end) : null };
    });
    return { ok: true, value: readWorkOverviewPage({ revision: this.navigationRevision, asOf: new Date().toISOString(), sections: page }) };
  };

  private overviewRows(includeLeads: boolean): Record<WorkSection, WorkOverviewRow[]> {
    const rows: Record<WorkSection, WorkOverviewRow[]> = { attention: [], results: [], progress: [], recent: [] };
    const context = (projectId: number) => {
      const project = this.projectRows.find(row => row.id === projectId)!;
      return { projectName: project.name, appearance: project.appearance, repoId: projectId,
        repoName: projectId === 1 ? 'payments-api' : projectId === 2 ? 'storefront' : 'dispatch' };
    };
    for (const session of this.sessionRows) {
      const task = this.taskRows.find(row => row.id === session.taskId)!;
      if (task.ownerOrchestratorId || session.id === 102) continue;
      const actionable = session.status === 'waiting', unread = session.status === 'review', running = session.status === 'running';
      const section = actionable ? 'attention' : unread ? 'results' : running ? 'progress' : 'recent';
      rows[section].push({
        ...context(task.projectId), key: 'session:' + session.id, taskName: task.name, title: session.name,
        destination: { kind: 'task', projectId: task.projectId, taskId: task.id, sessionId: session.id, actionable },
        signal: actionable ? 'question' : unread ? 'unread' : running ? 'running' : 'completed',
        at: session.updatedAt, text: actionable ? shippingQuestion : null, unread, working: running || actionable,
        ...(actionable ? { blocking: false } : {}),
      });
    }
    for (const task of this.taskRows.filter(row => row.id >= 100 && row.id < 200)) {
      const failed = task.state === 'failed';
      rows[failed ? 'attention' : 'recent'].push({ ...context(task.projectId), key: 'task:' + task.id, title: task.name, signal: failed ? 'failed' : 'idle',
        destination: { kind: 'task', projectId: task.projectId, taskId: task.id, sessionId: null, actionable: false },
        text: null, at: task.updatedAt, unread: false, working: false });
    }
    if (includeLeads) {
      const summaries = this.leads.filter(lead => lead.state === 'active').map(lead => this.summary(lead));
      const moving = new Set(summaries.filter(lead => lead.thinking || lead.working > 0).map(lead => lead.id));
      for (const decision of this.decisions.filter(row => row.state === 'open')) {
        const { id, leadId, projectId, version, leadTitle, question } = decision;
        rows.attention.push({
          ...context(projectId), key: 'decision:' + id, title: leadTitle, taskName: this.taskRows.find(row => row.id === decision.taskId)?.name,
          destination: { kind: 'decision', projectId, decisionId: id, leadId, version }, signal: 'decision', decisionKind: decision.kind,
          at: decision.createdAt, text: question, unread: false, working: moving.has(leadId),
        });
      }
      for (const lead of summaries) {
        const { id, title, projectId, total, working, ready, done, latestPublicUpdate: latest } = lead;
        const unread = lead.unread && !this.feed.reads.some(read => read.leadId === id &&
          read.rootId === latest?.rootId && read.throughId >= (latest?.messageId ?? 0));
        const taskId = lead.entries.find(entry => entry.stage === 'ready')?.taskId;
        const active = moving.has(id);
        rows[ready || unread ? 'results' : active ? 'progress' : 'recent'].push({
          ...context(projectId), key: 'lead:' + id, title, text: latest?.text ?? null, at: latest?.createdAt ?? lead.updatedAt,
          destination: { kind: 'lead', projectId, leadId: id, rootId: latest?.rootId, messageId: latest?.messageId, taskId: taskId ?? undefined },
          signal: ready ? 'review' : unread ? 'unread' : active ? 'running' : 'completed',
          working: active, unread, progress: { total, working, ready, done }, goalCompletedAt: lead.goalCompletedAt,
        });
      }
    }
    rows.attention.sort((a, b) => priority(a) - priority(b) || compareWork(a, b));
    for (const section of ['results', 'progress', 'recent'] as const) rows[section].sort((a, b) => compareWork(b, a));
    return rows;
  }

  private seedWork(): void {
    const ago = this.ago;
    this.sessionRows = this.sessionRows.map(row => row.id === 101 ? { ...row, updatedAt: ago(5) } : row);
    const task = (id: number, projectId: number, name: string, branchName: string, minutes: number): WorkspaceTask => ({
      id, projectId, repoId: projectId, name, branchName, updatedAt: ago(minutes), stage: 'active', state: 'ready', archivedAt: null,
      ...(projectId === 3 ? { repoName: 'dispatch' } : {}),
    });
    this.taskRows = this.taskRows.map(row => row.id === 13 ? { ...row, stage: 'active', updatedAt: ago(3) } : row);
    this.taskRows.push(
      task(303, 3, 'Correct delivery dates', 'fix/carrier-delay', 6),
      task(302, 3, 'Import tracking events', 'feat/carrier-events', 14),
      task(301, 3, 'Group split deliveries', 'feat/group-parcels', 53),
      ...backlog.map((name, i) => task(100 + i, 2, name, 'web/' + name.toLowerCase().replaceAll(' ', '-'), 65 + i * 7)),
      task(41, 2, 'Guest checkout', 'feat/guest-delivery', 26),
    );
    this.sessionRows.push(
      { id: 301, taskId: 303, repoId: 3, name: 'Show revised delivery dates', provider: 'codex', status: 'review', updatedAt: ago(6) },
      { id: 311, taskId: 302, repoId: 3, name: 'Replay carrier webhooks', provider: 'codex', status: 'running', quietSinceMs: this.now - 9 * 60_000, updatedAt: ago(14) },
      { id: 321, taskId: 301, repoId: 3, name: 'Keep parcels from the same order together', provider: 'codex', status: 'done', updatedAt: ago(53) },
      { id: 4101, taskId: 41, repoId: 2, name: 'Test guest checkout', provider: 'codex', status: 'running', updatedAt: ago(15) },
      { id: 4102, taskId: 41, repoId: 2, parentSessionId: 4101, name: 'Delivery promise', provider: 'codex', status: 'waiting', updatedAt: ago(26) },
    );
    this.sessionRows = this.sessionRows.map(session => session.id === 104 ? { ...session, status: 'running', updatedAt: ago(3) }
      : session.id === 221 ? { ...session, waitingOn: 'lead' } : session.id === 231 ? { ...session, status: 'done' } : session);
    this.decisions = this.decisions.map(row => ({ ...row, createdAt: ago(row.id === 31 ? 12 : 8) }));
    const brief = this.briefsGet;
    this.briefsGet = async (scope, id) => id !== 42 ? brief(scope, id) : {
      ok: true, value: { id, leadId: 87, title: 'Keyboard checkout', source: 'Checkout tests', version: 1, summary: walkthrough, evidence: [] },
    };
    this.leads = this.leads.map((lead): LeadDetail => {
      const post = this.posts.filter(message => message.leadId === lead.id).at(-1);
      if (!post) return lead;
      const latestPublicUpdate = { messageId: post.id, rootId: post.rootId ?? undefined, text: post.text, createdAt: post.createdAt };
      if (lead.id !== 87) return { ...lead, latestPublicUpdate, updatedAt: ago(8), createdAt: ago(180) };
      const active = lead.entries[0]!;
      return {
        ...lead, latestPublicUpdate, title: 'Keyboard checkout', updatedAt: ago(3), createdAt: ago(65), unread: true,
        goalCompletedAt: ago(19), walkthrough: { briefId: 42, createdAt: ago(19), summary: walkthrough },
        entries: [
          { ...active, id: 85, entryKey: 'tab', position: 0, title: 'Fix tab order', stage: 'merged', taskId: null, agentSessionId: null, branch: null },
          { ...active, id: 86, entryKey: 'challenge', position: 1, title: 'Return focus after bank challenge', stage: 'merged', taskId: null, agentSessionId: null, branch: null },
          { ...active, position: 2, title: 'Test saved card edits' },
        ],
      };
    });
  }

  private conversation(id: number, prompt: string, answer: string, state: Partial<SessionChatState>, minutes = 0): void {
    const items = [prompt, answer].map((text, i): SessionChatItem => ({
      id: id + '-' + i, kind: i ? 'assistant' : 'user', text, toolId: null, toolName: null, toolKind: null, input: '',
      timestamp: this.ago(minutes + (i ? 0 : 4)), truncated: false, error: false,
    }));
    this.chat.seed(id, { items, state: { ...previewChatState(), providerLocked: true, ...state } });
  }

  private seedConversations(): void {
    this.conversation(4102, 'Show a delivery date for guest checkout.',
      'Guests currently see the date only after payment. We already have a reliable estimate when they pick a shipping method. I can show it there or keep it in the final summary.', {
        phase: 'waiting', question: { id: 'guest-delivery', message: 'Choose where to show the estimate.', url: null,
          questions: [{ id: 'placement', question: shippingQuestion, multiple: false, options: [
            { label: 'Beside the shipping method', detail: 'Customers can compare delivery dates before paying.' },
            { label: 'In the order summary', detail: 'Show the selected date just before confirmation.' },
          ] }] },
      }, 26);
    this.conversation(301, 'Show the new delivery date when a carrier reports a delay.', completedReply, { unseenCompletionAt: this.ago(6) }, 6);
    this.conversation(311, 'Replay a day of tracking events.', 'I’m checking the order of delayed and duplicate carrier events.', { phase: 'running', canInterrupt: true }, 14);
    this.conversation(321, 'Can we group split shipments?', 'The order view now groups parcels by order and shows a tracking link for each one.', {}, 53);
    this.conversation(104, 'Check keyboard focus through checkout.', publicReply, { phase: 'running', canInterrupt: true }, 3);
    this.conversation(4101, 'Check guest checkout without an account.', 'I’m testing pickup and delivery while the date placement is being decided.', { phase: 'running', canInterrupt: true }, 15);
  }

  startParcelCheck(): void {
    this.conversation(321, 'Can we group split shipments?', 'I’m checking that the parcels stay grouped when a new tracking event arrives.', { phase: 'running', canInterrupt: true });
    this.sessionRows = this.sessionRows.map(row => row.id === 321 ? { ...row, status: 'running', updatedAt: this.ago(0) } : row);
    this.bump();
  }

  finishReplay(): void {
    this.conversation(311, 'Replay a day of tracking events.', 'All 842 events are accounted for. The importer ignored 17 duplicates.', { unseenCompletionAt: this.ago(0) });
    this.sessionRows = this.sessionRows.map(row => row.id === 311 ? { ...row, status: 'review', updatedAt: this.ago(0) } : row);
    this.bump();
  }
}
