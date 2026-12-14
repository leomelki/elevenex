import { DestroyRef, inject } from '@angular/core';
import {
  readLeadMessage, readLeadMessagePage, type LeadMessage, type LeadMessagesInput, type SessionChatItem,
} from '@elevenex/shared';
import { LeadFeedFixture } from './lead-feed-fixture';
import { LeadsWorkspaceFixture } from './leads-workspace-fixture';
import { previewChatState } from './session-chat-fixture';

const goal = 'Make sure customers can retry a payment without being charged twice.';
const plan = 'I found two paths worth checking. A bank can approve a payment before the response reaches checkout, and a customer can reopen the order on a second device.';
const firstAnswer = 'The bank approved the payment once. When the connection dropped, checkout reused the same payment key. All 200 retries returned the original receipt.';
const secondAnswer = 'The phone and laptop both showed receipt 1842. The order has one charge and one confirmation email.';
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

type Phase = NonNullable<LeadMessage['progress']>['phase'];

/** A check waits for a new receipt without changing or resending the request. */
class DeliveryFeed extends LeadFeedFixture {
  readonly requests: LeadMessagesInput[] = [];
  private receipt?: Promise<void>;
  releaseCheck?: () => void;

  constructor(private readonly publish: (reply?: LeadMessage) => void) {
    super(false, publish);
    inject(DestroyRef).onDestroy(() => this.releaseCheck?.());
    this.seed([
      { id: 1, leadId: 7, rootId: null, side: false, author: 'user', text: goal, delivery: 'completed', createdAt: ago(17) },
      { id: 2, leadId: 7, rootId: null, side: false, author: 'lead', text: plan, createdAt: ago(15) },
    ]);
  }

  holdCheck(): void {
    this.receipt = new Promise(resolve => { this.releaseCheck = resolve; });
  }

  override async page(input: LeadMessagesInput) {
    this.requests.push(input);
    // Only the targeted status read discovers the delayed receipt. A refresh
    // of the latest page cannot stand in for checking the original message.
    if (this.receipt && input.leadId === 7 && input.before === 5 && input.limit === 1) {
      await this.receipt;
      this.receipt = undefined;
      this.releaseCheck = undefined;
      this.progress(4, 'accepted');
    }
    const result = await super.page(input);
    if (!result.ok) return result;
    const pendingCount = this.rows.filter(row => row.leadId === input.leadId && row.delivery &&
      row.delivery !== 'completed' && row.delivery !== 'failed').length;
    return { ok: true as const, value: readLeadMessagePage({ ...result.value, pendingCount }) };
  }

  progress(id: number, phase: Phase, milestone?: string, sessionId?: number): void {
    const index = this.rows.findIndex(row => row.id === id && row.requestId);
    const row = this.rows[index];
    if (!row || row.delivery === 'completed') throw new Error('Expected a pending request on this Lead.');
    this.rows[index] = readLeadMessage({
      ...row,
      // Simulate elapsed work when the first request starts. Subsequent
      // milestones and receipts must leave both posting times untouched.
      createdAt: id === 3 && row.delivery === 'queued' ? ago(7) : row.createdAt,
      delivery: phase === 'waiting' ? 'queued' : phase === 'unconfirmed' ? 'unconfirmed' : 'accepted',
      response: { sourceMessageId: id, taskId: id === 3 ? 21 : undefined },
      progress: { phase, sessionId, updatedAt: ago(id === 3 && phase === 'active' ? 2 : 0), milestone },
      // Exercise older engine errors too. The UI must only show actionable guidance.
      error: phase === 'unconfirmed' ? 'Delivery is unconfirmed. Check the original conversation before starting a new one to continue queued messages.' : undefined,
    });
  }

  complete(id: number, text: string): void {
    const index = this.rows.findIndex(row => row.id === id && row.delivery === 'accepted');
    const row = this.rows[index];
    if (!row) throw new Error('Expected an accepted message before publishing the reply.');
    const response = { sourceMessageId: id, taskId: row.response?.taskId };
    const reply = readLeadMessage({ id: this.rows.at(-1)!.id + 1, leadId: row.leadId, rootId: row.rootId,
      author: 'lead', side: false, text, createdAt: ago(0), response });
    this.rows[index] = readLeadMessage({ ...row, delivery: 'completed', progress: undefined, error: undefined,
      response: { ...response, resultMessageId: reply.id } });
    this.rows.push(reply);
    this.publish(reply);
  }
}

/** Opt in at /leads-workspace?leads=on&delivery=1. No real host, network or provider. */
export class LeadDeliveryFixture extends LeadsWorkspaceFixture {
  override feed: DeliveryFeed;

  constructor() {
    super();
    this.feed = new DeliveryFeed(reply => {
      if (reply) {
        this.leads = this.leads.map(lead => lead.id !== reply.leadId ? lead : {
          ...lead, updatedAt: reply.createdAt, latestPublicUpdate: {
            messageId: reply.id, rootId: reply.rootId ?? undefined, text: reply.text, createdAt: reply.createdAt,
          },
        });
      }
      this.bump();
    });
    const lead = this.leads.find(row => row.id === 7)!;
    this.decisions = [];
    this.leads = [{ ...lead, title: 'Payment retries', goal, goalState: 'planning', threadedMessages: true,
      createdAt: ago(17), updatedAt: ago(15), latestPublicUpdate: { messageId: 2, text: plan, createdAt: ago(15) },
      entries: lead.entries.filter(entry => entry.taskId === 21 || entry.taskId === 23).map((entry, position) => ({
        ...entry, position, stage: 'planned', pr: undefined, lastReport: null,
        title: entry.taskId === 21 ? 'Trace payment keys' : 'Test a lost bank response',
      })) }];
    this.taskRows = this.taskRows.filter(task => task.id === 21 || task.id === 23).map(task => ({
      ...task, name: this.leads[0]!.entries.find(entry => entry.taskId === task.id)!.title, updatedAt: ago(12),
    }));
    this.sessionRows = this.sessionRows.filter(row => row.id === 211 || row.id === 231).map(row => ({
      ...row, name: row.id === 211 ? 'Follow one order through the gateway' : 'Interrupt checkout after approval',
      provider: 'codex', status: 'idle', updatedAt: ago(12),
    }));
    this.transcript(901, goal, plan);
    this.bump();
  }

  private transcript(id: number, prompt: string, answer: string, running = false): void {
    const items = [prompt, answer].map((text, index): SessionChatItem => ({
      id: id + '-' + index, kind: index ? 'assistant' : 'user', text, timestamp: ago(index ? 1 : 7),
      toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false,
    }));
    this.chat.seed(id, { items, state: { ...previewChatState(), providerLocked: true,
      phase: running ? 'running' : 'idle', canInterrupt: running } });
  }

  startWork(): void {
    this.feed.progress(3, 'active', undefined, 901);
    this.transcript(211, 'Follow one order through the gateway.', 'The first approval and the retry have the same payment key.', true);
    this.transcript(231, 'Drop the connection after approval.', 'I’m replaying the lost response in the checkout test.', true);
    this.transcript(901, this.feed.sent[0]!.text, 'I started the gateway trace and the browser replay.', true);
    this.updateWork('working');
  }

  publishProgress(milestone: string, id = 3): void {
    this.feed.progress(id, 'active', milestone, id === 3 ? 901 : undefined);
    this.bump();
  }

  syncReply(): void {
    this.feed.progress(3, 'syncing', undefined, 901);
    this.transcript(901, this.feed.sent[0]!.text, firstAnswer);
    this.transcript(211, 'Follow one order through the gateway.', 'All 200 retries used the original payment key.');
    this.transcript(231, 'Drop the connection after approval.', 'Checkout found the original receipt after reconnecting.');
    this.updateWork('ready');
  }

  /** A separate follow-up lacks a receipt. The first message never loses its acceptance. */
  finishFirst(): void {
    this.feed.progress(4, 'unconfirmed', undefined, 901);
    this.feed.complete(3, firstAnswer);
  }

  finishFollowUp(): void {
    this.feed.complete(4, secondAnswer);
  }

  private updateWork(stage: 'working' | 'ready'): void {
    const running = stage === 'working';
    this.leads = this.leads.map(lead => ({ ...lead, thinking: running, goalState: running ? 'working' : 'ready_for_review',
      updatedAt: ago(0), entries: lead.entries.map(entry => ({ ...entry, stage })) }));
    this.sessionRows = this.sessionRows.map(row => ({ ...row, status: running ? 'running' : 'done', updatedAt: ago(0) }));
    this.bump();
  }
}
