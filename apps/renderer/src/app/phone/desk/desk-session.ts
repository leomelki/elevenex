import { Injectable, inject, signal } from '@angular/core';
import type { BackendResult, LeadGoal, LeadLimits, LeadReceipt, LeadTarget, SessionChatCommandReply } from '@elevenex/shared';
import { routePath } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { leadKey, type DeskCommand, type LeadRoute, type Section } from './desk-model';
import { readReply, replyKey } from './reply-writing';

export type MessageContext =
  | { kind: 'reply'; id: string }
  | { kind: 'result'; candidate: string; checkedAt?: number; task: number; subject: string };

export interface LimitDraft {
  readonly original: LeadLimits;
  readonly parallel: string;
  readonly assignments: string;
  readonly options: LeadLimits;
}

export class LeadPlace {
  readonly section = signal<Section>('Progress');
  readonly talk = signal<string | null>(null);
  readonly context = signal<MessageContext | null>(null);
  readonly expanded = signal<number | null>(null);
  readonly byGroup = signal(false);
  readonly check = signal<string | null>(null);
  readonly limits = signal<LimitDraft | null>(null);

  selectTalk(id: string): void {
    const context = this.context();
    if (context?.kind !== 'reply' || context.id !== id) this.context.set(null);
    this.talk.set(id);
  }
}

export interface DeskNotice extends LeadTarget {
  readonly scope: string;
  readonly title: string;
  readonly message: string;
  readonly revision: number;
  readonly kind: 'ok' | 'error' | 'unknown';
  readonly accepted?: string;
  readonly undo?: { question: string; choice: string };
}

export interface DecisionDraft {
  readonly pick: number;
  readonly mode: 'Note' | 'My answer' | 'Ask lead' | 'Delegate';
}
type DeskAction = DeskCommand | { action: 'resume-queue' };
type DeskReceipt = LeadReceipt | SessionChatCommandReply;

export function messageKey(target: LeadGoal, context: MessageContext | null): string {
  if (!context) return replyKey(target, 'lead');
  if (context.kind === 'reply') return replyKey(target, 'reply', context.id);
  const part = ['result', context.task, context.candidate, context.checkedAt, context.subject].join('/');
  return leadKey(target) + '/' + part;
}

/** One machine provider survives tab and lease changes. A different pairing gets an empty book. */
@Injectable({ providedIn: 'root' })
class DeskSessions {
  readonly machines = new WeakMap<PhoneWorkspace, DeskSession>();
}

export function injectDesk(): DeskSession {
  const hub = inject(PhoneWorkspace), machines = inject(DeskSessions).machines;
  let desk = machines.get(hub);
  if (!desk) {
    desk = new DeskSession(hub);
    machines.set(hub, desk);
  }
  return desk;
}

function receiptMatches(goal: LeadGoal, command: DeskAction, receipt: DeskReceipt): boolean {
  if (command.action === 'resume-queue') return 'accepted' in receipt && receipt.accepted;
  if (!('revision' in receipt)) return false;
  if (receipt.task !== goal.task || receipt.session !== goal.session ||
      receipt.revision < goal.revision + (command.action === 'read' ? 0 : 1)) return false;
  // The plan can already have changed while delivery to the agent is uncertain.
  if (command.action === 'tell' && (!receipt.prompt || !receipt.delivery)) return false;
  if (receipt.delivery !== null && (!receipt.prompt || !['queued', 'pending', 'accepted'].includes(receipt.delivery))) return false;
  if (command.action !== 'close') return true;
  if (!receipt.closedTasks) return false;
  // A task already closed before this operation isn't in the closure receipt.
  const allowed = new Set([goal.task, ...command.children]);
  return receipt.closedTasks.includes(goal.task) && receipt.closedTasks.every(id => allowed.delete(id));
}

function success(goal: LeadGoal, cmd: DeskAction, receipt: DeskReceipt): string {
  switch (cmd.action) {
    case 'resume-queue': return 'Queue resumed';
    case 'decide': return cmd.answer.kind === 'option' ? goal.question!.choice.options[cmd.answer.index]!.title :
      cmd.answer.kind === 'custom' ? 'Your answer was sent' : 'Left to the lead';
    case 'defer': return goal.question?.deferred ? 'Back in Needs you' : 'Saved for later';
    case 'undo': return 'Choice reopened. Edits kept.';
    case 'tell': return 'delivery' in receipt && receipt.delivery === 'queued' ? 'Message queued' :
      'delivery' in receipt && receipt.delivery === 'pending' ? 'Message recorded. Waiting for the lead.' : 'Message sent to the lead';
    case 'read': return 'Marked as read';
    case 'take': return 'Dispatch stopped. The task is yours.';
    case 'handback': return 'Handed back to the agent';
    case 'pause': return cmd.paused ? 'Team paused' : 'Lead resumed';
    case 'limits': return 'Limits saved';
    case 'accept': return 'Accepted locally. Nothing was pushed.';
    case 'close': return cmd.remote ? 'Pushed to ' + cmd.remote + '/' + goal.branch + ' and finished.' :
      goal.closed?.remote || goal.published ? 'Finished locally. The earlier push is unchanged.' : 'Finished locally. Nothing was pushed.';
    case 'reopen': return goal.closed?.remote || goal.published ? 'Reopened locally. The push is unchanged.' : 'Reopened locally';
  }
}

export class DeskSession {
  readonly limit = signal(5);
  readonly requestLimit = signal(5);
  readonly replyLimit = signal(5);
  readonly selections = new Map<string, DecisionDraft>();
  private readonly writing = signal<ReadonlyMap<string, string>>(new Map());
  private readonly places = new Map<string, LeadPlace>();
  private readonly working = signal<ReadonlySet<number>>(new Set());
  readonly notices = signal<readonly DeskNotice[]>([]);
  constructor(private readonly hub: PhoneWorkspace) {
    if (hub.writing) this.writing.set(new Map(hub.writing.restore('reply', readReply)));
  }

  place(target: LeadTarget): LeadPlace {
    const key = leadKey(target), place = this.places.get(key) ?? new LeadPlace();
    this.places.delete(key);
    this.places.set(key, place);
    if (this.places.size > 64) this.places.delete(this.places.keys().next().value!);
    return place;
  }

  open(target: LeadTarget, section: Section = 'Progress', talk?: string): void {
    const route: LeadRoute = { screen: 'lead', taskId: target.task, sessionId: target.session };
    const place = this.place(target);
    place.section.set(section);
    if (talk) place.selectTalk(talk);
    this.hub.nav.remember(routePath(route), { top: 0 });
    this.hub.nav.open(route);
  }

  chat(target: LeadTarget): void {
    this.hub.nav.thread({ taskId: target.task, sessionId: target.session }, 'desk');
  }

  draft(key: string): string { return this.writing().get(key) ?? ''; }
  full(key: string): boolean {
    return !!this.hub.writing && this.writing().size >= 96 && !this.writing().has(key);
  }

  write(key: string, value: string, recover = false): void {
    if (value && this.full(key)) return;
    const drafts = new Map(this.writing());
    drafts.delete(key);
    if (value) drafts.set(key, value);
    if (drafts.size > 96) drafts.delete(drafts.keys().next().value!);
    if (recover || !value) this.hub.writing?.update('reply', key, value ? { key, text: value } : null);
    this.writing.set(drafts);
  }

  clearSent(key: string, sent: string): void {
    if (sent && this.draft(key) === sent) this.write(key, '');
  }

  pending(task: number): boolean { return this.working().has(task) || this.hub.leads.pending(task); }
  notice(target: LeadTarget) {
    return this.notices().find(row => row.task === target.task && row.session === target.session &&
      (row.scope === this.hub.scope() || row.kind === 'unknown'));
  }

  dismiss(notice: DeskNotice): void { this.notices.update(rows => rows.filter(row => row !== notice)); }
  private record(notice: DeskNotice): void {
    this.notices.update(rows => [notice, ...rows.filter(row => row.task !== notice.task && row.kind === 'unknown'),
      ...rows.filter(row => row.task !== notice.task && row.kind === 'error').slice(0, 7)]);
  }

  /** LeadStore's desktop command path can move the selection. Phone requires the exact receipt
   * and the transport's unknown-outcome flag, even if a different tab is now in front. */
  async run(goal: LeadGoal, command: DeskAction, check?: () => Promise<boolean>): Promise<boolean> {
    const scope = this.hub.scope(), { task, session, revision, title } = goal;
    if (!scope || this.pending(task) || this.notice(goal)?.kind === 'unknown') return false;
    const target = { scope, task, session, title, revision };
    this.working.update(set => new Set(set).add(task));
    const previous = this.notice(goal);
    if (previous) this.dismiss(previous);
    let submitted = false;
    try {
      if (check && !await check() || this.hub.scope() !== scope) return false;
      submitted = true;
      let result: BackendResult<DeskReceipt>;
      try {
        result = command.action === 'resume-queue'
          ? await this.hub.api.sessionChatCommand(scope, { taskId: task, sessionId: session, action: { type: 'resume-queue' } })
          : await this.hub.api.workspaceChangeLead(scope, { task, revision, requestId: crypto.randomUUID(), command });
      } catch {
        result = { ok: false, error: { code: 'outcome-unknown', message: '' } };
      }
      const publishing = command.action === 'close' && !!command.remote;
      if (this.hub.scope() !== scope || (result.ok ? !receiptMatches(goal, command, result.value) :
        result.error.code !== 'http' || result.error.status === 408 || (result.error.status ?? 500) >= 500 ||
          publishing && result.error.status === 409)) {
        this.record({ ...target, kind: 'unknown', message: publishing ?
          'Push or finish unclear. Check the remote branch and tasks before continuing. Nothing will be retried.' :
          'Delivery unclear. Check the lead and conversation before continuing. Nothing will be sent again automatically.' });
        return false;
      }
      if (!result.ok) {
        this.record({ ...target, kind: 'error', message: result.error.message });
        return false;
      }
      const message = success(goal, command, result.value);
      const undo = command.action === 'decide' && command.answer.kind === 'option' ?
        { question: command.question, choice: message } : undefined;
      this.record({ ...target, revision: 'revision' in result.value ? result.value.revision : revision, kind: 'ok', message, undo,
        ...(command.action === 'accept' ? { accepted: command.candidate } : {}) });
      return true;
    } finally {
      if (submitted && this.hub.scope() === scope) void this.hub.leads.refresh();
      this.working.update(set => { const next = new Set(set); next.delete(task); return next; });
    }
  }

  /** Never apply a receipt to somebody else's later decision, even if the option has the same name. */
  async undo(notice: DeskNotice): Promise<void> {
    const { task, session, scope, undo } = notice;
    const route = this.hub.nav.route();
    if (!undo || this.pending(task) || scope !== this.hub.scope() || this.notice(notice) !== notice) return;
    const plan = await this.hub.leads.readPlan(task, true);
    if (this.hub.scope() !== scope || this.hub.nav.route() !== route || this.notice(notice) !== notice) return;
    if (!plan.ok) {
      this.record({ ...notice, kind: 'error', message: plan.error.message });
      return;
    }
    const goal = plan.value.goal;
    if (goal.task !== task || goal.session !== session || !goal.canUndo || goal.paused || goal.closed || goal.question ||
        goal.revision !== notice.revision || goal.chosen && goal.chosen !== undo.choice) {
      this.record({ ...notice, undo: undefined, kind: 'error', message: 'The plan changed. Review the current choice on the lead before undoing.' });
      return;
    }
    if (await this.run(goal, { action: 'undo' }) && this.hub.scope() === scope && this.hub.nav.route() === route)
      this.hub.nav.open({ screen: 'lead', taskId: task, sessionId: session, question: undo.question });
  }
}
