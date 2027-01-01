import type { LeadCard, LeadGoal, LeadLive, LeadOption, LeadWorker } from '@elevenex/shared';
import type { Status } from '../ui';

/** How one task of a goal is doing, in the order the bar fills. */
export type WorkerMark = 'done' | 'running' | 'yours' | 'returned' | 'you' | 'failed' | 'waiting' | 'planned';

export const WORKER_LABELS: Readonly<Record<WorkerMark, string>> = {
  done: 'Finished', running: 'Running', yours: 'Yours', returned: 'Returned', you: 'Needs you',
  failed: 'Failed', waiting: 'Waiting', planned: 'Not started',
};
const ORDER = Object.keys(WORKER_LABELS);

/** One row of Progress. `line` says what matters now, `tone` how loudly. */
export interface WorkerRow {
  readonly worker: LeadWorker;
  readonly mark: WorkerMark;
  readonly line: string;
  readonly harness?: string;
  /** The brief this task would get from the option being looked at. */
  readonly preview: boolean;
}

export function finished(worker: LeadWorker): boolean {
  return worker.state === 'integrated' || worker.state === 'checked' || worker.state === 'returned' && worker.role === 'investigator';
}

/** Unfinished tasks that this one starts after. */
export function waitsFor(worker: LeadWorker, goal: LeadGoal): readonly LeadWorker[] {
  return worker.after.flatMap(id => goal.workers.find(other => other.task === id && !finished(other)) ?? []);
}

/** Whether the open question decides what this task does. */
function asks(worker: LeadWorker, goal: LeadGoal): boolean {
  return !!goal.question && !goal.question.deferred && goal.question.choice.options.some(option => option.impacts.some(impact => impact.task === worker.task));
}

export function markOf(worker: LeadWorker, goal: LeadGoal, live?: LeadLive): WorkerMark {
  if (finished(worker)) return 'done';
  if (live?.status === 'waiting') return 'you';
  if (worker.state === 'held') return 'yours';
  if (live?.status === 'running') return 'running';
  if (worker.state === 'failed' || live?.status === 'failed') return 'failed';
  if (worker.state === 'blocked') return asks(worker, goal) ? 'you' : 'waiting';
  if (worker.state === 'returned') return 'returned';
  if (waitsFor(worker, goal).length || goal.paused) return 'waiting';
  // Assigned, and its conversation has ended its turn or not begun one.
  return worker.state === 'assigned' && live?.status !== 'queued' ? 'returned' : 'planned';
}

export function workerRow(worker: LeadWorker, goal: LeadGoal, live?: LeadLive, option?: LeadOption | null): WorkerRow {
  const mark = markOf(worker, goal, live), impact = option?.impacts.find(change => change.task === worker.task);
  const before = waitsFor(worker, goal);
  const line = impact?.brief
    ?? (mark === 'you' ? live?.status === 'waiting' ? 'Asked something in its conversation' : 'Waits for your answer'
      : mark === 'running' ? live?.doing || worker.note || 'Starting'
      : mark === 'yours' ? 'With you. Hand it back when you are done'
      : before.length ? 'After ' + before.map(other => other.name).join(', ')
      : goal.paused && mark === 'waiting' ? 'Paused with the goal'
      : mark === 'returned' && worker.state === 'returned' ? 'Back with the lead'
      : worker.note || worker.brief);
  return { worker, mark, line, harness: live?.harness, preview: !!impact };
}

/** Marks sorted so that the bar fills from the left and never reorders by itself. */
export function barMarks(rows: readonly WorkerRow[]): readonly WorkerMark[] {
  return rows.map(row => row.mark).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
}

/** The same bar where only totals are known. */
export function cardMarks(card: LeadCard, running: number): readonly WorkerMark[] {
  const total = card.children.length, open = Math.max(0, total - card.done), busy = Math.min(open, running);
  const asked = card.question && !card.question.deferred ? Math.min(open - busy, card.question.blocked) : 0;
  return [
    ...Array<WorkerMark>(card.done).fill('done'), ...Array<WorkerMark>(busy).fill('running'),
    ...Array<WorkerMark>(asked).fill('you'), ...Array<WorkerMark>(open - busy - asked).fill('planned'),
  ];
}

/** Leads are conversations, so they wear the glyph of one. */
export function cardStatus(card: LeadCard, running: boolean): Status {
  if (card.question && !card.question.deferred && !card.paused) return 'attention';
  if (running && !card.paused) return 'running';
  return card.children.length > 0 && card.done === card.children.length ? 'done' : 'queued';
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
export function withoutContext(text: string): string { return text.replace(/^About (?:“[^\n]*” \(still open\)|the result at \w{1,12})\n\n/, ''); }

const NUMBERS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
/** Small counts read as words in a headline. */
export function spelled(number: number): string { return NUMBERS[number] ?? String(number); }
