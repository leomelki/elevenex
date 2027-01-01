import type { LeadCommand, LeadDetail, LeadGoal, LeadTalk, LeadTarget, LeadWorker } from '@elevenex/shared';
import { unread } from '../../leads/goal-view';
import { finished, waitsFor, type WorkerRow } from '../../leads/lead-view';
import type { DeskRoute } from '../navigation/phone-route';

export type LeadRoute = Extract<DeskRoute, { screen: 'lead' }>;
export const sections = ['Progress', 'Team', 'Replies', 'Manage'] as const;
export type Section = typeof sections[number];
export type DeskCommand = Exclude<LeadCommand, { action: 'start' }>;

export function leadKey(target: LeadTarget): string { return target.task + '/' + target.session; }

export function fits(text: string, bytes: number): boolean {
  return !!text.trim() && !text.includes('\0') && new TextEncoder().encode(text.trim()).length <= bytes;
}

/** One card pins the oldest unseen reply even if it is outside the eight-message detail window. */
export function exchanges(detail: LeadDetail, pinned?: LeadTalk): readonly LeadTalk[] {
  const talks = detail.talks ?? [];
  if (!pinned || !unread(pinned)) return talks;
  const full = talks.find(row => row.id === pinned.id);
  if (!full && (talks.length < 8 || pinned.at > talks[talks.length - 1]!.at)) return talks;
  return [full ?? pinned, ...talks.filter(row => row.id !== pinned.id)];
}

export function workerGroups(rows: readonly WorkerRow[], replaced: readonly number[], byGroup: boolean) {
  const earlier = new Set(replaced);
  const groups = new Map<string, WorkerRow[]>();
  const previous: WorkerRow[] = [];
  if (!byGroup) for (const name of ['Now', 'Next', 'Finished']) groups.set(name, []);
  for (const row of rows) {
    if (earlier.has(row.worker.task)) { previous.push(row); continue; }
    const name = byGroup ? row.worker.group.trim() || 'Other tasks' : row.mark === 'done' ? 'Finished' :
      row.mark === 'waiting' || row.mark === 'planned' ? 'Next' : 'Now';
    const group = groups.get(name);
    if (group) group.push(row);
    else groups.set(name, [row]);
  }
  const active = [...groups].flatMap(([title, items]) => items.length ? [{ id: title, title, rows: items }] : []);
  if (previous.length) active.push({ id: '', title: 'Earlier attempts', rows: previous });
  return active;
}

export function canTake(worker: LeadWorker): boolean {
  return worker.role === 'builder' && worker.state !== 'held' && !finished(worker);
}

export function handbackBlock(detail: LeadDetail, worker: LeadWorker): string {
  const goal = detail.goal, limits = goal.limits;
  if (goal.paused) return 'Resume the lead before handing back.';
  const waiting = waitsFor(worker, goal);
  if (waiting.length) return 'Waiting for ' + waiting.map(row => row.name).join(', ') + '.';
  if (limits.assignments !== null && goal.used >= limits.assignments) return 'The assignment limit has been reached.';
  if (limits.parallel !== null) {
    const running = new Set(detail.live.filter(row => row.status === 'running').map(row => row.session));
    if (goal.workers.filter(row => row.task !== worker.task && (row.state === 'assigned' || running.has(row.session))).length >= limits.parallel)
      return 'All agent slots are in use.';
  }
  return '';
}

/** The summary is a hint. Only an ordered, independent check of this commit can authorize a local decision. */
export function verified(goal: LeadGoal): boolean {
  const proof = goal.proof;
  return !!proof && !proof.stale && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(goal.candidate) && proof.candidate === goal.candidate &&
    !!goal.criteria.length && proof.checks.length === goal.criteria.length &&
    proof.checks.every((check, i) => check.criterion === goal.criteria[i] && check.verdict === 'passed') &&
    goal.workers.some(row => row.task === proof.task && row.session === proof.session && row.role === 'verifier');
}

export function publishTarget(detail: LeadDetail): string | null {
  const { goal, remote } = detail;
  if (!remote || goal.closed || goal.published?.candidate === goal.candidate ||
      !goal.branch || /[\s\p{C}]/u.test(remote + goal.branch)) return null;
  return remote;
}

/** A preflight must not substitute a newer plan, another checkout or a different destination. */
export function sameDecision(before: LeadDetail, after: LeadDetail, command: DeskCommand): boolean {
  const a = before.goal, b = after.goal;
  if (a.task !== b.task || a.session !== b.session || a.project !== b.project || a.revision !== b.revision ||
      a.candidate !== b.candidate || a.branch !== b.branch || a.paused !== b.paused || a.closed?.at !== b.closed?.at ||
      a.closed?.remote !== b.closed?.remote || a.question?.id !== b.question?.id) return false;
  switch (command.action) {
    case 'accept':
    case 'close':
      return JSON.stringify(a.proof) === JSON.stringify(b.proof) &&
        JSON.stringify(a.published) === JSON.stringify(b.published) &&
        (command.action !== 'close' || command.remote === null || publishTarget(after) === command.remote) &&
        a.workers.length === b.workers.length && a.workers.every((w, index) =>
          w.task === b.workers[index]?.task && w.session === b.workers[index]?.session);
    case 'undo': return b.canUndo && a.chosen === b.chosen;
    case 'defer':
    case 'decide': return JSON.stringify(a.question) === JSON.stringify(b.question);
    case 'take':
    case 'handback': return a.workers.find(w => w.task === command.child)?.session === b.workers.find(w => w.task === command.child)?.session;
    case 'tell': return !command.candidate || JSON.stringify(a.proof) === JSON.stringify(b.proof);
    default: return true;
  }
}

export function permitted(detail: LeadDetail, command: DeskCommand, talks: readonly LeadTalk[], finishedGoal: boolean): boolean {
  const g = detail.goal, q = g.question;
  if (command.action === 'reopen') return !!g.closed;
  if (finishedGoal || g.closed && command.action !== 'close') return false;
  if (command.action === 'read') return talks.some(row => unread(row) && row.id === command.prompt);
  if (command.action === 'pause') return g.paused !== command.paused;
  if (command.action === 'limits') return true; // Machine-specific bounds are checked by LeadStore.
  if (command.action === 'take') return g.workers.some(row => row.task === command.child && canTake(row));
  if (g.paused) return false;
  switch (command.action) {
    case 'handback': return g.workers.some(w => w.task === command.child && w.role === 'builder' &&
      w.state === 'held' && !handbackBlock(detail, w) && (!command.note || fits(command.note, 4000)));
    case 'undo': return g.canUndo && !q;
    case 'defer': return q?.id === command.question;
    case 'decide': {
      if (!q || q.id !== command.question) return false;
      const answer = command.answer;
      if (answer.kind === 'delegate') return q.choice.delegable;
      if (answer.kind === 'custom') return fits(answer.text, 4000);
      const option = q.choice.options[answer.index];
      return !!option && (!answer.note || fits(answer.note, 4000)) &&
        option.impacts.every(change => g.workers.some(w => w.task === change.task && w.state !== 'held' && !finished(w)));
    }
    case 'tell':
      return fits(command.text, 16000) && (!command.question || q?.id === command.question) &&
        (!command.candidate || !!g.proof && !g.proof.stale && g.proof.candidate === command.candidate && g.candidate === command.candidate) &&
        (!command.replyTo || !command.question && !command.candidate && talks.some(row => row.id === command.replyTo && unread(row)));
    case 'accept': return !q && !g.closed && !g.proof?.accepted && verified(g) && command.candidate === g.candidate;
    case 'close':
      return !q && !!g.proof?.accepted && verified(g) && command.candidate === g.candidate &&
        (command.remote === null || command.remote === publishTarget(detail)) &&
        command.children.length === g.workers.length && command.children.every((id, i) => id === g.workers[i]?.task) &&
        !detail.live.some(row => row.status === 'running' || row.status === 'waiting');
  }
}
