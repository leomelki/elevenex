import { Injectable } from '@angular/core';
import type {
  BackendResult, ComposerDraftTarget, EnvironmentSelection, InboxApi, InboxCommand, InboxDetail, InboxEvent,
  InboxOutcome, InboxPage, InboxQuery, InboxReceipt, SessionChatDraftEdit, SessionChatDraftText, SessionChatItem,
} from '@elevenex/shared';
import { ConnectedWorkspaceFixture } from './connected-workspace-fixture';
import { previewChatState } from './session-chat-fixture';

const timestamp = Date.UTC(2026, 11, 29, 9, 37);
const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const problem = (message: string): BackendResult<never> => ({ ok: false, error: { code: 'http', status: 409, message } });

function event(id: number, kind: InboxEvent['kind'], text: string, extra: Partial<InboxEvent> = {}): InboxEvent {
  return { id, kind, text, authorId: null, revision: 1, at: timestamp - (50 - id) * 60_000, sourceId: null,
    candidate: null, evidence: null, gaps: null, stale: false, ...extra };
}

function outcome(id: number, title: string, extra: Partial<InboxOutcome> = {}): InboxOutcome {
  return { id, title, project: 'Forma', projectId: 1, owner: 'Nora', ownerId: 101, taskId: 11,
    parentId: null, role: 'lead', state: 'active', priority: false, running: false, decisions: 0, headline: '',
    resultId: null, revision: 1, generation: 1, updatedAt: timestamp - (5 - id) * 360_000, ...extra };
}

export function previewInbox(): InboxDetail[] {
  const goal = 'Let guests pay without an account, send a receipt and count each sale once. Show me before launch.';
  const question = 'Should the receipt offer an account?';
  const delivery = event(37, 'result', 'Guest purchases appear in sales once, even when the payment provider retries the confirmation.', {
    candidate: '84bf8372b5fe04602211f804e4ed0fcaf90e3b18',
    evidence: 'One receipt for order #1048 reached the guest inbox. After a second confirmation, sales stayed at **$48** for one order.',
    gaps: 'The live payment provider was not connected.', revision: 3, authorId: 103, sourceId: 36,
  });
  return [
    { outcome: outcome(5, 'Guest checkout', { headline: question, decisions: 1, revision: 4, running: true }),
      goal, brief: 'Guests can pay and receive a receipt without signing up.',
      decisions: [{ id: 48, question, recommendation: 'I’d keep the receipt simple. An optional link would let shoppers save their order, but it adds a step to a small screen.',
        affected: 'Only the invitation is waiting. Guests can pay either way, and work on receipts and sales continues.', choices: ['Receipt only', 'Offer an account'] }],
      result: null, events: [
        event(48, 'decision', question, { authorId: 101, revision: 4, sourceId: 47 }),
        event(47, 'finding', 'The sign-up panel hides the receipt on a narrow phone.', { authorId: 101, revision: 3, evidence: 'The receipt fell below the fold at 360 px.' }),
        event(46, 'activity', 'Checked the order reference in receipts and sales.', { authorId: 101, revision: 2 }),
        event(45, 'goal', goal),
      ], before: null },
    { outcome: outcome(4, 'Guest sales', { headline: 'A retried payment now counts as one sale', resultId: delivery.id, role: 'worker',
        taskId: 12, ownerId: 103, owner: 'Leo', revision: 3, state: 'ready' }),
      goal: 'Count each sale once, even after a retry.', brief: 'Reconcile guest payments with the sales report.',
      decisions: [], result: delivery, events: [delivery, event(36, 'finding', 'Order #1048 appeared twice in the report.', { authorId: 103, revision: 2 }),
        event(35, 'result', 'First reporting preview', { stale: true, gaps: 'Retries were not checked.' })], before: null },
    { outcome: outcome(3, 'Search relevance', { role: 'worker', owner: 'Mira', ownerId: 102, running: true, priority: true, headline: 'Checking product matches on mobile' }),
      goal: 'Improve search alongside checkout.', brief: 'Bring exact product matches to the top without burying good alternatives.',
      decisions: [], result: null, events: [event(31, 'reply', 'I’m checking the ordering against the last 240 searches.', { authorId: 102 }),
        event(30, 'message', 'What are you checking?'), event(29, 'correction', 'Also check mobile.')], before: null },
    { outcome: outcome(2, 'Webhook retries', { project: 'Relay', projectId: 2, taskId: 13, ownerId: 104, owner: 'Theo', state: 'paused', headline: 'Waiting for the next delivery window' }),
      goal: 'Recover delayed invoices without sending one twice.', brief: 'Match invoice requests to their receipts before retrying.',
      decisions: [], result: null, events: [event(12, 'control', 'Paused by you.')], before: null },
  ];
}

/** Preview-only engine and local draft adapter. No code in the product imports this. */
@Injectable()
export class InboxFixture extends ConnectedWorkspaceFixture implements InboxApi {
  details = previewInbox();
  readonly commands: InboxCommand[] = [];
  readonly receipts = new Map<string, InboxReceipt>();
  readonly drafts = new Map<string, SessionChatDraftText>();
  mode: 'ready' | 'held' | 'failed' = 'ready';
  answerElsewhere = false;
  private release?: () => void;

  constructor() {
    super();
    this.rows.patchTask(11, { name: 'Guest checkout', branchName: 'guest-checkout', projectName: 'Forma' });
    this.rows.patchTask(12, { name: 'Guest sales', branchName: 'guest-sales', projectName: 'Forma' });
    this.rows.patchTask(13, { name: 'Webhook retries', branchName: 'webhook-retries', projectName: 'Relay' });
    for (const { outcome, goal, brief, result } of this.details) {
      const owner = outcome.role === 'lead' ? 'Project lead' : 'Owner · ' + outcome.title;
      this.rows.patchSession(outcome.ownerId, { name: owner, status: 'done' });
      const item = (kind: SessionChatItem['kind'], text: string): SessionChatItem => ({
        id: 'preview-' + outcome.id + '-' + kind, kind, text, timestamp: new Date(outcome.updatedAt).toISOString(),
        toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false,
      });
      this.chat.seed(outcome.ownerId, {
        items: [item('user', goal), item('assistant', result?.text ?? brief)], state: previewChatState(),
      });
    }
  }

  override workspaceProjects = async () => ok({
    inbox: true, nextCursor: null, earlier: false, changes: this.rows.at(), activity: this.rows.activity(),
    items: [{ id: 1, name: 'Forma', agentInstructions: '', appearance: { hue: 'ocean' as const, look: 'letters' as const } },
      { id: 2, name: 'Relay', agentInstructions: '', appearance: { hue: 'plum' as const, look: 'letters' as const } }],
  });

  async sessionChatDraftRead(_environment: EnvironmentSelection, target: ComposerDraftTarget) {
    return { identity: 'preview', draft: this.drafts.get(JSON.stringify(target)) ?? { text: '' } };
  }
  async sessionChatDraftSave(_environment: EnvironmentSelection, _identity: string, edit: SessionChatDraftEdit) {
    this.drafts.set(JSON.stringify(edit.target), edit.draft);
  }

  scene(state: 'ready' | 'empty' | 'recovery' | 'failed' | 'held' | 'roles'): void {
    this.mode = state === 'held' || state === 'failed' ? state : 'ready';
    this.details = state === 'empty' ? [] : previewInbox();
    if (state === 'roles') {
      this.details = this.details.map(detail => ({
        ...detail, outcome: { ...detail.outcome, owner: detail.outcome.role === 'lead' ? 'Project lead' : 'Owner · ' + detail.outcome.title },
      }));
      const current = this.details[1]!;
      this.details[1] = {
        ...current, outcome: { ...current.outcome, headline: 'Retried payments now count as **one sale** in the [sales report](report.md).' },
        result: { ...current.result!, evidence: 'I reproduced the duplicate receipt by replaying the guest confirmation after a reload. ' +
          'I repeated the same steps on this snapshot, checked that the total stayed at **$48**, then submitted a different order and verified it appeared separately.' },
      };
    }
    if (state === 'recovery') {
      const first = this.details[0]!;
      this.details[0] = { ...first, decisions: [], outcome: { ...first.outcome, state: 'recovery', decisions: 0, running: false,
        headline: 'The session ended while checking guest payments. The last delivery is unconfirmed.' } };
    }
    this.release?.();
    this.rows.announce({ inbox: true });
  }

  async inbox(_scope: string, query: InboxQuery): Promise<BackendResult<InboxPage>> {
    const rows = this.details.map(detail => detail.outcome).filter(row => !query.projectId || query.projectId === row.projectId);
    const needsInput = (row: InboxOutcome) => !!row.decisions || row.state === 'recovery';
    const items = rows.filter(row => (!query.before || row.id < query.before) && (!query.attentionOnly || needsInput(row) || row.state === 'ready'));
    const limit = query.limit ?? 40;
    return ok({ items: items.slice(0, limit), before: items.length > limit ? items[limit - 1]!.id : null,
      mainReady: this.rows.tasks.some(task => task.state === 'ready'),
      attention: rows.filter(needsInput).length, ready: rows.filter(row => row.state === 'ready').length,
      lead: query.projectId ? rows.find(row => row.role === 'lead') : undefined, main: rows.find(row => row.role === 'main') });
  }

  async inboxDetail(_scope: string, id: number): Promise<BackendResult<InboxDetail>> {
    if (this.mode === 'held') await new Promise<void>(resolve => { this.release = resolve; });
    if (this.mode === 'failed') return problem('The goal could not be loaded.');
    const detail = this.details.find(detail => detail.outcome.id === id);
    return detail ? ok(detail) : problem('The goal is no longer available.');
  }

  async inboxReceipt(_scope: string, id: string) { return ok(this.receipts.get(id) ?? null); }
  async inboxCommand(_scope: string, command: InboxCommand): Promise<BackendResult<InboxReceipt>> {
    this.commands.push(command);
    const id = 'outcomeId' in command ? command.outcomeId : 6 + this.commands.length;
    const existing = this.details.find(row => row.outcome.id === id);
    if (command.kind === 'new' || command.kind === 'main') {
      const row = outcome(id, command.kind === 'main' ? 'Main' : command.text.slice(0, 60), command.kind === 'main'
        ? { role: 'main', project: '', projectId: null, owner: 'Main' } : { projectId: command.projectId, role: 'worker', running: true });
      this.details.unshift({ outcome: row, goal: command.text, brief: command.text, decisions: [], result: null,
        events: [event(id + 100, command.kind === 'main' ? 'message' : 'goal', command.text)], before: null });
    } else if (existing) {
      const row = existing.outcome;
      if (this.answerElsewhere && command.kind === 'answer') {
        this.answerElsewhere = false;
        this.details = this.details.map(detail => detail !== existing ? detail : {
          ...existing, decisions: [], outcome: { ...row, revision: row.revision + 1, decisions: 0, headline: 'Receipt only' },
          events: [event(110, 'answer', 'Receipt only', { sourceId: command.decisionId }), ...existing.events],
        });
        this.rows.announce({ inbox: true });
        return problem('This decision was answered in another window.');
      }
      const next = { ...row, revision: row.revision + 1 };
      if (command.kind === 'answer') { next.decisions = 0; next.headline = command.text; }
      if (command.kind === 'prioritize') next.priority = !next.priority;
      if (command.kind === 'pause') next.state = 'paused';
      if (command.kind === 'resume') next.state = 'active';
      if (command.kind === 'stop') next.state = 'stopped';
      if (command.kind === 'handoff') next.generation++;
      if (command.kind === 'accept') next.state = 'accepted';
      const edit = event(this.commands.length + 100, command.kind === 'steer' ? 'correction' :
        command.kind === 'message' || command.kind === 'answer' ? command.kind : 'control', 'text' in command ? command.text : command.kind,
        { sourceId: command.kind === 'answer' ? command.decisionId : null });
      this.details = this.details.map(detail => detail !== existing ? detail : {
        ...existing, outcome: next, decisions: next.decisions ? existing.decisions : [], events: [edit, ...existing.events],
      });
    } else return problem('This goal has changed.');
    const receipt = { requestId: command.requestId, outcomeId: id, eventId: this.commands.length + 100,
      revision: (existing?.outcome.revision ?? 0) + 1, generation: 1 };
    this.receipts.set(command.requestId, receipt);
    this.rows.announce({ inbox: true });
    return ok(receipt);
  }
}
