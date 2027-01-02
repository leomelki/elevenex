import type { SessionAgentUpdate } from '@elevenex/shared';
import type { ChatExchange, WorkStep } from '../conversation.models';
import { returnProblems, type AgentReturn, type AgentReturnOutcome, type ChatGoal, type ReturnProblem } from './agent-returns.models';
import { agentSenderSelection, agentSenderTitle, type AgentWorkReply } from './agent-work.models';

/** One exchange as the chat shows it. */
export interface ChatRow {
  readonly exchange: ChatExchange;
  /** The agents that came back here, also those of the exchanges that follow while nobody says anything. */
  readonly returns?: readonly AgentReturn[];
  /** Nothing stands for a turn in which nobody did anything. */
  readonly turn: boolean;
  readonly steps: readonly WorkStep[];
  /** What went wrong with agents that came back during this turn. Its work is folded, this is not. */
  readonly problems: readonly ReturnProblem[];
}

/** An agent came back or wrote. Neither a person nor an assignment began this exchange. */
export function isAgentEvent(exchange: ChatExchange): boolean {
  return !!exchange.sender && exchange.sender.purpose !== 'assignment';
}

function silent(exchange: ChatExchange): boolean {
  const saved = exchange.deferredWork;
  return exchange.status === 'done' && !exchange.steps.length && !exchange.answer.trim() && !exchange.error && !exchange.files?.length &&
    !exchange.reviewAvailable && !exchange.changesNote && !exchange.agentCards?.length && !exchange.returnedTo?.length &&
    !(saved && (saved.failures || saved.events || saved.error || Object.values(saved.counts).some(Boolean)));
}

const DELIVERED: Readonly<Partial<Record<NonNullable<AgentWorkReply['delivery']>, AgentReturnOutcome>>> = {
  message: 'message', completed: 'returned', failed: 'failed', stopped: 'stopped', decision: 'decision', unavailable: 'unknown',
};
const TOLD: Readonly<Record<SessionAgentUpdate['outcome'], AgentReturnOutcome>> = { completed: 'returned', failed: 'failed', decision: 'decision' };
/** Clocks of one machine, read at two places. */
const SLACK = 1000;

interface Arrival { readonly session: number; readonly at: number | undefined; readonly row: AgentReturn }
interface Hidden { readonly exchange: string; readonly from: number; readonly to: number }

/**
 * Turns messages of agents into events of the talk. Owned by one chat: it keeps
 * what did not change, so that a streamed word leaves every other row alone.
 */
export class ChatRows {
  private kept: ReadonlyMap<string, ChatRow> = new Map();

  /** `before` and `after`: more of the conversation exists than these exchanges. */
  project(exchanges: readonly ChatExchange[], goal: ChatGoal | undefined, before = false, after = false): readonly ChatRow[] {
    const arrivals = new Map<string, readonly Arrival[]>();
    const joined = new Map<string, Arrival>();
    for (const exchange of exchanges) {
      if (isAgentEvent(exchange)) arrivals.set(exchange.id, began(exchange, goal));
      if (!goal) continue;
      for (const step of exchange.steps) {
        const arrival = step.agentReply && duringTurn(step, step.agentReply, goal);
        if (arrival) joined.set(exchange.id + '/' + step.id, arrival);
      }
    }
    const { known, unseen } = goal ? this.reported(exchanges, goal, arrivals, joined, before, after) : { known: undefined, unseen: undefined };
    const settle = ({ row }: Arrival): AgentReturn => {
      const outcome = row.outcome === 'decision' ? undefined : known?.get(row.id);
      return outcome ? { ...row, outcome } : row;
    };
    const rows: ChatRow[] = [];
    /** The row whose line takes the next return, while nobody has said anything since. */
    let open = -1;
    exchanges.forEach((exchange, index) => {
      const event = arrivals.get(exchange.id)?.map(settle);
      const steps = this.steps(exchange, step => { const arrival = joined.get(exchange.id + '/' + step.id); return arrival && settle(arrival); });
      const back = steps === exchange.steps ? [] : steps.flatMap(step => step.agentReturns ?? []);
      const quiet = !!event && silent(exchange);
      // One that was watched stays until something follows, so that nothing leaves in front of the reader.
      rows.push({ exchange, steps, turn: !quiet || !!exchange.isNew && index === exchanges.length - 1, problems: returnProblems([...back, ...unseen?.get(exchange.id) ?? []]),
        ...(event && open < 0 ? { returns: event } : {}) });
      if (event && open >= 0) rows[open] = { ...rows[open]!, returns: [...rows[open]!.returns!, ...event] };
      open = !quiet ? -1 : open < 0 ? index : open;
    });
    const next = rows.map(row => keepRow(this.kept.get(row.exchange.id), row));
    this.kept = new Map(next.map(row => [row.exchange.id, row]));
    return next;
  }

  /** Each report to the plan belongs to the first return after it. */
  private reported(exchanges: readonly ChatExchange[], goal: ChatGoal, arrivals: ReadonlyMap<string, readonly Arrival[]>, joined: ReadonlyMap<string, Arrival>, before: boolean, after: boolean) {
    const known = new Map<string, AgentReturnOutcome>(), unseen = new Map<string, Pick<AgentReturn, 'name' | 'outcome'>[]>();
    const all = [...arrivals.values()].flat().concat([...joined.values()]).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    const start = before ? exchanges.find(exchange => exchange.startedAt !== undefined)?.startedAt ?? Infinity : -Infinity;
    // A saved turn says how many agents joined it and not which. When one reported meanwhile, it was that one.
    const hidden = exchanges.flatMap(({ id, startedAt, duration, deferredWork }): readonly Hidden[] =>
      deferredWork?.events && !deferredWork.ready && startedAt !== undefined ? [{ exchange: id, from: startedAt, to: startedAt + (duration ?? 0) * 1000 }] : []);
    for (const [session, member] of Object.entries(goal.members)) {
      const mine = all.filter(arrival => arrival.session === Number(session) && arrival.at !== undefined);
      for (const report of [...member.reports].sort((a, b) => a.at - b.at)) {
        // Who came back with it may be further up than what is loaded.
        if (report.at < start) continue;
        const inside = hidden.find(turn => report.at >= turn.from && report.at <= turn.to);
        if (inside) { unseen.set(inside.exchange, [...unseen.get(inside.exchange) ?? [], { name: member.name, outcome: report.outcome }]); continue; }
        const arrival = mine.find(row => row.at! + SLACK >= report.at);
        if (arrival) known.set(arrival.row.id, report.outcome);
      }
      const last = mine.at(-1);
      if (!last || after || !member.latest || known.has(last.row.id) || member.reports.some(report => report.at > last.at! + SLACK)) continue;
      if (member.latest !== 'stopped' || last.row.outcome === 'failed') known.set(last.row.id, member.latest);
    }
    return { known, unseen };
  }

  /** Agents that came back during a turn of the lead are lines of its work. Neighbours share one. */
  private steps(exchange: ChatExchange, returned: (step: WorkStep) => AgentReturn | undefined): readonly WorkStep[] {
    const steps: WorkStep[] = [];
    let changed = false;
    for (const step of exchange.steps) {
      const row = returned(step), last = steps.at(-1);
      if (!row) { steps.push(step); continue; }
      changed = true;
      // The answer stands in front of this step, so its line begins there.
      if (last?.agentReturns && step.id !== exchange.answerBeforeStepId) steps[steps.length - 1] = { ...last, agentReturns: [...last.agentReturns, row] };
      else steps.push({ id: step.id, kind: 'tool', marker: 'event', status: 'done', agentReturns: [row] });
    }
    return changed ? steps : exchange.steps;
  }
}

function began(exchange: ChatExchange, goal: ChatGoal | undefined): readonly Arrival[] {
  const sender = exchange.sender!, at = exchange.startedAt, time = exchange.time || undefined;
  const base = { message: exchange.id, time, task: !!goal };
  if (!sender.updates?.length) {
    const { mentions, attachments } = exchange;
    return [{ session: sender.session.sessionId, at, row: { ...base, ...named(sender.session, goal), id: exchange.id, outcome: 'message', text: exchange.prompt, truncated: false,
      ...(mentions?.length ? { mentions } : {}), ...(attachments?.length ? { attachments } : {}) } }];
  }
  return sender.updates.map((update, index): Arrival => {
    const session = update.session.sessionId === sender.session.sessionId ? { ...update.session, ...sender.session } : update.session;
    return { session: session.sessionId, at, row: { ...base, ...named(session, goal), id: index ? exchange.id + ':' + index : exchange.id,
      outcome: TOLD[update.outcome] ?? 'unknown', text: update.reply ?? '', truncated: update.truncated === true } };
  });
}

function duringTurn(step: WorkStep, reply: AgentWorkReply, goal: ChatGoal): Arrival | undefined {
  const { sender, delivery, at } = reply, outcome = delivery && DELIVERED[delivery];
  // A reply the lead waited for keeps its link and its files.
  if (!outcome || sender.kind !== 'session' || reply.replyId) return undefined;
  const session = { ...sender.session, title: agentSenderTitle(sender), selection: agentSenderSelection(sender) };
  return { session: session.sessionId, at, row: { ...named(session, goal), id: step.id, message: step.id, outcome, text: reply.text, truncated: reply.truncated, task: true,
    ...(at === undefined ? {} : { time: new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }) } };
}

function named(session: NonNullable<ChatExchange['sender']>['session'], goal: ChatGoal | undefined): Pick<AgentReturn, 'name' | 'repo' | 'harness' | 'target'> {
  const member = goal?.members[session.sessionId];
  return { name: member?.name || session.title || 'Session ' + session.sessionId, harness: member?.harness ?? session.selection?.provider,
    // A return does not say which task it is about. Its conversation is only found with it.
    target: { kind: 'session', session: member && session.taskId === undefined ? { ...session, taskId: member.task } : session }, ...(member?.repo ? { repo: member.repo } : {}) };
}

function keepRow(old: ChatRow | undefined, next: ChatRow): ChatRow {
  if (!old) return next;
  const returns = keepReturns(old.returns, next.returns);
  const steps = next.steps === next.exchange.steps ? next.steps : keepSteps(old.steps, next.steps);
  const problems = old.problems.length === next.problems.length && old.problems.every((row, index) => sameFields(row, next.problems[index]!)) ? old.problems : next.problems;
  return old.exchange === next.exchange && old.turn === next.turn && old.returns === returns && old.steps === steps && old.problems === problems
    ? old : { exchange: next.exchange, turn: next.turn, steps, problems, ...(returns ? { returns } : {}) };
}
function keepSteps(old: readonly WorkStep[], next: readonly WorkStep[]): readonly WorkStep[] {
  const before = new Map(old.map(step => [step.id, step]));
  const steps = next.map(step => {
    const same = before.get(step.id);
    return step.agentReturns && same?.agentReturns && keepReturns(same.agentReturns, step.agentReturns) === same.agentReturns ? same : step;
  });
  return steps.length === old.length && steps.every((step, index) => step === old[index]) ? old : steps;
}
function keepReturns(old: readonly AgentReturn[] | undefined, next: readonly AgentReturn[] | undefined): readonly AgentReturn[] | undefined {
  if (!old || !next) return next;
  const rows = next.map((row, index) => old[index] && sameReturn(old[index], row) ? old[index] : row);
  return rows.length === old.length && rows.every((row, index) => row === old[index]) ? old : rows;
}
function sameReturn(a: AgentReturn, b: AgentReturn): boolean {
  const { target, ...rest } = a, { target: other, ...others } = b;
  if (target.kind !== 'session' || other.kind !== 'session') return false;
  const from = target.session, to = other.session;
  return from.sessionId === to.sessionId && from.taskId === to.taskId && from.title === to.title && sameFields(rest, others);
}
function sameFields<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a) as (keyof T)[];
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}
