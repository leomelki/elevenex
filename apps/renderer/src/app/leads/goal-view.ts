import type { LeadCard, LeadEvidence, LeadGoal, LeadMoment, LeadOpenPoint, LeadTalk, LeadVerdict, WorkspaceGitSummary } from '@elevenex/shared';

export type CheckState = 'open' | 'running' | LeadVerdict;
export interface Check {
  readonly id: string;
  readonly text: string;
  readonly state: CheckState;
  readonly detail?: string;
  readonly proof?: LeadEvidence;
  readonly how?: string;
  readonly tries?: number;
  readonly stale?: boolean;
}
export interface LooseEnd extends LeadOpenPoint {
  readonly id: string;
  readonly ask: string;
  readonly detail?: string;
}

export const PHASE_LABELS = {
  planning: 'Planning', building: 'Building', checking: 'Checking', fixing: 'Fixing',
  asking: 'Needs you', ready: 'Ready to review', done: 'Accepted', paused: 'Paused',
  waiting: 'Waiting', stopped: 'Stopped', stale: 'Check again', failed: 'Needs work', closing: 'Close interrupted',
};
export type Phase = keyof typeof PHASE_LABELS;
export function working(phase: Phase): boolean {
  return phase === 'planning' || phase === 'building' || phase === 'checking' || phase === 'fixing';
}
export function unread(talk: LeadTalk): boolean {
  return talk.state === 'answered' || talk.state === 'stopped';
}

export interface GoalSummary {
  readonly phase: Phase;
  readonly checks: readonly Check[];
  readonly headline: string;
  readonly since: number;
}
export interface GoalView extends GoalSummary {
  readonly task: number;
  readonly ends: readonly LooseEnd[];
  readonly moments: readonly (LeadMoment & { readonly detail?: string })[];
  readonly diff?: { readonly added: number; readonly removed: number; readonly files: number };
  readonly checkedAt?: number;
  readonly replaced: readonly number[];
}

/** Old plans keep their full observation behind the same disclosure. */
export function briefLine(text: string, limit = 60): string {
  const clean = text.trim().split(/\r?\n|(?<=[.!?])\s+/u, 1)[0] ?? '';
  const letters = Array.from(clean);
  return letters.length > limit ? letters.slice(0, limit - 1).join('').trimEnd() + '…' : clean;
}

function phaseOf(checks: readonly Check[], active: boolean, checking: boolean, accepted: boolean, stale = false): Phase {
  const failed = checks.some(c => c.state === 'failed');
  if (!stale && checks.length && checks.every(c => c.state === 'passed')) return accepted ? 'done' : 'ready';
  if (active) {
    if (checking) return 'checking';
    if (failed) return 'fixing';
    return checks.length ? 'building' : 'planning';
  }
  if (stale) return 'stale';
  if (!checks.length) return 'waiting';
  if (failed || checks.some(c => c.state === 'untested')) return 'failed';
  return 'waiting';
}

export function cardView(card: LeadCard, active: boolean, since: number): GoalSummary {
  const checks = (card.checks ?? []).map((state, index) => ({ state, id: String(index), text: '' }));
  const phase = card.closing ? 'closing' : card.paused ? 'paused' : card.question && !card.question.deferred ? 'asking' :
    card.stopped && !active ? 'stopped' :
    phaseOf(checks, active, !!card.checking, !!card.accepted, card.stale);
  return { phase, checks, since, headline: briefLine(card.headline || (phase === 'done' ? 'Saved on its branch' : phase === 'ready' ? 'All checks passed' : card.next)) };
}

function openPoints(goal: LeadGoal): LooseEnd[] {
  const proof = goal.proof;
  if (!proof || proof.stale) return [];
  const points: LeadOpenPoint[] = [...proof.open ?? []];
  for (const [kind, field] of [['untested', proof.gaps], ['risk', proof.risk]] as const) {
    if (field && !/^(?:none|nothing|n\/a|no(?: known)? (?:risks?|gaps?))[.!]?$/iu.test(field.trim())) points.push({ kind, text: field });
  }
  return points.map(({ kind, text }, i) => {
    const label = briefLine(text, 50);
    return { kind, id: proof.candidate + '-' + i, text: label, detail: label === text ? undefined : text,
      ask: kind === 'risk' ? 'Fix “' + label + '” and verify the result.' : 'Check “' + label + '” and report what you find.' };
  });
}

export function goalView(goal: LeadGoal | null, active: boolean, since: number, git?: WorkspaceGitSummary | null, failed = false): GoalView {
  if (!goal) return { task: 0, phase: 'waiting', headline: '', since: 0, checks: [], ends: [], moments: [], replaced: [] };
  const proof = goal.proof;
  const checking = goal.workers.some(w => w.role === 'verifier' && w.state === 'assigned');
  const checks = goal.criteria.map((criterion, index): Check => {
    const found = proof?.checks.find(c => c.criterion === criterion);
    const stale = !!found && !!proof?.stale;
    const state = !stale && found ? found.verdict : active && checking ? 'running' : 'open';
    const text = criterion.length > 40 ? briefLine(criterion, 40) : criterion;
    return { id: goal.task + '-' + index + '-' + criterion, text, detail: text !== criterion ? criterion : undefined, state, stale,
      tries: proof?.attempts?.[index], proof: found?.proof, how: found?.observation };
  });
  const phase = goal.closed ? 'closing' : goal.paused ? 'paused' : goal.question && !goal.question.deferred ? 'asking' :
    failed && !active ? 'stopped' : phaseOf(checks, active, checking, !!proof?.accepted, proof?.stale);
  const headline = phase === 'stopped' ? 'Open the conversation to see what happened.' : phase === 'stale' ? 'The work changed since verification.' :
    phase === 'closing' ? (goal.closed?.remote ? 'Already pushed. Finish closing the tasks.' : 'Some tasks may still be open.') :
    phase === 'done' ? goal.published?.candidate === goal.candidate ? 'Pushed to ' + goal.published.remote + '/' + goal.branch : 'Saved on ' + goal.branch :
    phase === 'ready' ? proof?.headline || 'All checks passed' :
    phase === 'failed' ? proof?.headline || 'Review the checks below.' : briefLine(goal.next || goal.summary);
  const moments = goal.moments?.length ? goal.moments : goal.changes.map((detail, index): LeadMoment & { detail?: string } => {
    const text = briefLine(detail, 32);
    return { revision: -index, kind: 'plan', text, at: goal.dated?.[index] ?? 0, task: null, detail: text === detail ? undefined : detail };
  });
  const replaced = goal.workers.flatMap(w => w.replaces ? [w.replaces] : []);
  if (proof && !proof.stale && proof.checks.every(c => c.verdict === 'passed')) {
    for (const worker of goal.workers) {
      if (worker.role === 'verifier' && worker.state === 'failed') replaced.push(worker.task);
    }
  }
  return { task: goal.task, phase, headline, since, checks, moments, replaced, ends: openPoints(goal), checkedAt: proof?.checkedAt,
    ...(git?.taskId === goal.task && git.files ? { diff: { added: git.additions, removed: git.deletions, files: git.files } } : {}) };
}

export function stagesOf(phase: Phase, checks: readonly Check[]) {
  const at = phase === 'ready' || phase === 'done' ? 4 : phase === 'checking' || phase === 'failed' || phase === 'stale' ? 2 : checks.length ? 1 : 0;
  return ['Plan', 'Build', 'Check', 'Ready'].map((label, index) => ({ id: label, label,
    state: index < at ? 'done' : index > at ? 'open' : working(phase) ? 'running' : 'waiting' }));
}

export function clock(from: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - from) / 1000)), minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + ':' + String(seconds % 60).padStart(2, '0') : Math.floor(minutes / 60) + ' h ' + String(minutes % 60).padStart(2, '0');
}
