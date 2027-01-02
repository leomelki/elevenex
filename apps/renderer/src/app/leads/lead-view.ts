import type { LeadCard, LeadGoal, LeadLive, LeadOption, LeadRepo, LeadWorker } from '@elevenex/shared';
import { agentIdentity, type AgentMember, type AgentReturnOutcome } from '../conversation';

/** The current responsibility of one task in the goal. */
export type WorkerMark = 'done' | 'running' | 'yours' | 'returned' | 'you' | 'failed' | 'stopped' | 'waiting' | 'planned';

export const WORKER_LABELS: Readonly<Record<WorkerMark, string>> = {
  done: 'Finished', running: 'Running', yours: 'Yours', returned: 'Returned', you: 'Needs you',
  failed: 'Failed', stopped: 'Stopped', waiting: 'Waiting', planned: 'Not started',
};

/** One row of Progress. `line` says what matters now, `tone` how loudly. */
export interface WorkerRow {
  readonly worker: LeadWorker;
  readonly mark: WorkerMark;
  readonly line: string;
  readonly harness?: string;
  /** Model and effort. Empty for a goal of an older engine, which names only its agent. */
  readonly agent: string;
  /** The agent in full, and why it does this task. */
  readonly who: string;
  /** Only for a goal over several repositories. */
  readonly repo?: string;
  /** The brief this task would get from the option being looked at. */
  readonly preview: boolean;
  /** How its turns ended, as far as the plan remembers. */
  readonly ends: Pick<AgentMember, 'reports' | 'latest'>;
}

/** The repositories to tell apart. One repository needs no name, so it gives none. */
export function repositories(goal: LeadGoal | null | undefined): readonly LeadRepo[] {
  return goal?.repos && goal.repos.length > 1 ? goal.repos : [];
}
export function repoOf(worker: LeadWorker, goal: LeadGoal): LeadRepo | undefined {
  return goal.repos?.find(row => row.repo === worker.repo) ?? goal.repos?.[0];
}
export function isPushed(row: Pick<LeadRepo, 'candidate' | 'published'>): boolean { return row.published?.candidate === row.candidate; }

/** Names in a sentence. A long list ends with how many more there are. */
export function listed(names: readonly string[], most = 3): string {
  if (names.length < 2) return names[0] ?? '';
  const shown = names.length > most ? names.slice(0, most - 1) : names.slice(0, -1);
  return shown.join(', ') + ' and ' + (names.length > most ? names.length - shown.length + ' more' : names.at(-1));
}

/** `short` has the model and effort alone, to stand beside the logo of the harness. */
export function agentOf(worker: LeadWorker, harness = worker.harness, short = false): string {
  const model = worker.model?.split('/').at(-1);
  if (!harness || !model && !worker.effort && !worker.harness) return short ? '' : worker.agent;
  return agentIdentity({ provider: harness, model, effort: worker.effort ?? undefined }, !short);
}

export function finished(worker: LeadWorker): boolean {
  return worker.state === 'integrated' || worker.state === 'checked' || worker.state === 'returned' && worker.role === 'investigator';
}

/** Unfinished tasks that this one starts after. */
export function waitsFor(worker: LeadWorker, goal: LeadGoal): readonly LeadWorker[] {
  return worker.after.flatMap(id => goal.workers.find(other => other.task === id && !finished(other)) ?? []);
}

/** Whether the question decides what this task does. */
function decides(question: LeadGoal['question'], worker: LeadWorker): boolean {
  return !!question?.choice.options.some(option => option.impacts.some(impact => impact.task === worker.task));
}

export function markOf(worker: LeadWorker, goal: LeadGoal, live?: LeadLive): WorkerMark {
  if (finished(worker)) return 'done';
  if (live?.status === 'waiting') return 'you';
  if (worker.state === 'held') return 'yours';
  if (live?.status === 'running') return 'running';
  if (worker.state === 'failed' || live?.status === 'failed') return 'failed';
  // Without a decision to wait for, its agent said that it cannot go on, or ended without handing in.
  if (worker.state === 'blocked') return !decides(goal.question, worker) ? 'stopped' : goal.question!.deferred ? 'waiting' : 'you';
  if (worker.state === 'returned') return 'returned';
  if (waitsFor(worker, goal).length || goal.paused) return 'waiting';
  if (worker.state !== 'assigned' || live?.status === 'queued' || live?.status === 'new') return 'planned';
  // Its turn is over and nothing was handed in, as after somebody stopped it. Without news of it nobody can tell.
  return live ? 'stopped' : 'returned';
}

/** The plan remembers the last moments of a goal. The state of a task says how its last turn ended, also after that. */
function endsOf(worker: LeadWorker, goal: LeadGoal): WorkerRow['ends'] {
  const reports = (goal.moments ?? []).flatMap(({ task, at, kind, text }): readonly { at: number; outcome: AgentReturnOutcome }[] =>
    task !== worker.task ? [] : kind === 'passed' || kind === 'blocked' ? [{ at, outcome: kind }]
      : kind === 'failed' ? [{ at, outcome: text.startsWith('Untested') ? 'checks-open' : 'checks-failed' }] : []);
  const checks = worker.role === 'verifier' && goal.proof?.task === worker.task && !goal.proof.checks.some(check => check.verdict === 'failed') ? 'checks-open' : 'checks-failed';
  const latest = worker.state === 'checked' ? 'passed' : worker.state === 'held' ? 'stopped' : worker.state === 'failed' && worker.role === 'verifier' ? checks : undefined;
  return { reports, latest };
}

/** The agents of a goal by their conversation, for the chat of its lead. */
export function goalMembers(rows: readonly WorkerRow[]): Readonly<Record<string, AgentMember>> {
  return Object.fromEntries(rows.map(({ worker, repo, harness, ends }) => [worker.session, { task: worker.task, name: worker.name, repo, harness, ...ends }]));
}

export function workerRow(worker: LeadWorker, goal: LeadGoal, live?: LeadLive, option?: LeadOption | null): WorkerRow {
  const mark = markOf(worker, goal, live), impact = option?.impacts.find(change => change.task === worker.task);
  const before = waitsFor(worker, goal);
  const activity = live?.doing || worker.note;
  const line = impact?.brief
    ?? (mark === 'you' ? live?.status === 'waiting' ? 'Asked something in its conversation' : 'Waits for your answer'
      : mark === 'running' ? activity && activity !== worker.name ? activity : 'Starting'
      : mark === 'yours' ? 'With you. Hand it back when you are done'
      : mark === 'stopped' ? worker.state === 'assigned' ? 'Write in its conversation to go on' : worker.note || 'The lead decides what happens next'
      : before.length ? 'After ' + before.map(other => other.name).join(', ')
      : goal.paused && mark === 'waiting' ? 'Paused with the goal'
      : mark === 'returned' && worker.state === 'returned' ? 'Back with the lead'
      : worker.note || worker.brief);
  const harness = worker.harness ?? live?.harness, who = agentOf(worker, harness);
  return { worker, mark, line, harness, agent: agentOf(worker, harness, true), who: worker.why ? who + '\n' + worker.why : who,
    repo: repositories(goal).length ? repoOf(worker, goal)?.name : undefined, preview: !!impact, ends: endsOf(worker, goal) };
}

export function count(number: number, one: string, many = one + 's'): string {
  return number + ' ' + (number === 1 ? one : many);
}

/** One plain reason for its place in the queue. */
export function whyNow(card: LeadCard, now = Date.now()): string {
  const question = card.question;
  if (!question) return card.next;
  if (question.urgent) return 'Time sensitive';
  if (question.blocked) return question.blocked === 1 ? '1 task waits for this' : question.blocked + ' tasks wait for this';
  return 'Asked ' + ago(question.created, now);
}

export function ago(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + ' min ago';
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + ' h ago';
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** The first line of a message about what was on screen. It reads well in the conversation, because the person sees it there. */
export function aboutQuestion(title: string): string { return 'About “' + title + '” (still open)'; }
export function aboutResult(candidate: string): string { return 'About the result at ' + candidate.slice(0, 12); }
/** What the person wrote below that line. */
export function withoutContext(text: string): string { return text.replace(/^About (?:“[^\n]*” \(still open\)|the result at \w{1,12}|the check “[^\n]*”)\n\n/, ''); }

const NUMBERS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
/** Small counts read as words in a headline. */
export function spelled(number: number): string { return NUMBERS[number] ?? String(number); }
