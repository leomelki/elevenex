/**
 * One dominant signal per row, by the fixed priority of the leads plan (§3.2,
 * §3.3). Pure functions: rows show the signal, and accessible names carry it
 * together with the other facts.
 */
import { isEntryFinished, type LeadEntryView, type LeadRowView } from './lead.models';

export type LeadSignalKind =
  | 'attention'
  | 'failed'
  | 'running'
  | 'quiet'
  | 'asked'
  | 'unread'
  | 'review'
  | 'done'
  | 'planned'
  | 'none';

export interface LeadSignal {
  readonly kind: LeadSignalKind;
  /** Short trailing words for the sidebar, such as “6m” or “#1931”. */
  readonly trailing?: string;
  /** Accessible words for the dominant fact. */
  readonly label: string;
  /** Counts for aggregate rows (◆ 2, ⟳ 9). */
  readonly count?: number;
}

/** Signal order: lower wins. Quiet shares Running's position so a long build never looks failed. */
export const SIGNAL_ORDER: readonly LeadSignalKind[] = ['attention', 'failed', 'running', 'quiet', 'asked', 'unread', 'review', 'done', 'planned', 'none'];

/** The single signal for one plan entry. `titleOf` resolves dependency keys to titles. */
export function entrySignal(entry: LeadEntryView, leadTitle: string, titleOf: (entryKey: string) => string | undefined = () => undefined): LeadSignal {
  if (entry.waitingOn === 'you') return { kind: 'attention', label: 'Needs your decision' };
  if (entry.stage === 'failed' || entry.execution === 'failed')
    return { kind: 'failed', trailing: 'failed', label: entry.error ? `Agent failed: ${entry.error}` : 'Agent failed' };
  if (entry.execution === 'running') {
    if (entry.longCommand)
      return { kind: 'running', trailing: entry.longCommand.elapsed, label: `Running ${entry.longCommand.command} for ${entry.longCommand.elapsed}` };
    return { kind: 'running', trailing: entry.elapsed, label: entry.elapsed ? `Working for ${entry.elapsed}` : 'Working' };
  }
  if (entry.execution === 'quiet') {
    const quiet = entry.quietFor ?? '';
    return { kind: 'quiet', trailing: quiet ? `quiet ${quiet}` : 'quiet', label: quiet ? `No activity for ${quiet}; nothing running` : 'No activity; nothing running' };
  }
  if (entry.waitingOn === 'lead') return { kind: 'asked', label: `Waiting for ${leadTitle} to answer` };
  if (entry.unread) return { kind: 'unread', label: 'New reply' };
  if (entry.stage === 'ready')
    return { kind: 'review', trailing: entry.pr, label: entry.pr ? `Pull request ${entry.pr} ready for review` : 'Ready for review' };
  if (entry.stage === 'merged') return { kind: 'done', label: 'Merged' };
  if (entry.stage === 'closed') return { kind: 'done', label: 'Closed' };
  if (entry.stage === 'cancelled') return { kind: 'done', label: 'Cancelled' };
  if (entry.stage === 'planned' || entry.stage === 'queued' || entry.stage === 'starting') return plannedSignal(entry, titleOf);
  if (entry.stage === 'released') return { kind: 'none', label: 'Yours now' };
  return { kind: 'none', label: entry.stage === 'reported' ? 'Reported' : 'Idle' };
}

function plannedSignal(entry: LeadEntryView, titleOf: (entryKey: string) => string | undefined): LeadSignal {
  if (entry.stage === 'starting') return { kind: 'planned', trailing: 'starting', label: 'Starting' };
  if (entry.waitingOn === 'slot' && entry.queueReason)
    return { kind: 'planned', trailing: `queued · ${entry.queueReason}`, label: `Queued: ${entry.queueReason}` };
  const after = entry.after ?? [];
  if (after.length && entry.waitingOn !== 'none') {
    const titles = after.map(key => titleOf(key) ?? key);
    const trailing = after.length === 1 ? `waits for ${titles[0]}` : `waits for ${after.length}`;
    return { kind: 'planned', trailing, label: `Planned, after ${joinWords(titles)}` };
  }
  if (entry.waitingOn === 'approval') return { kind: 'planned', trailing: 'needs approval', label: 'Planned, waits for your approval' };
  return { kind: 'planned', trailing: 'next', label: 'Planned, next' };
}

/** The lead row's aggregate: ◆ N → ✕ → ⟳ N → • → “N PRs” → ✓ (§3.3). */
export function leadSignal(lead: LeadRowView): LeadSignal {
  if (lead.decisions > 0)
    return { kind: 'attention', count: lead.decisions, label: count(lead.decisions, 'decision waiting', 'decisions waiting') };
  if (lead.health !== 'ok') return { kind: 'failed', label: 'Stopped responding' };
  if (lead.working > 0) return { kind: 'running', count: lead.working, label: count(lead.working, 'agent working', 'agents working') };
  if (lead.unread) return { kind: 'unread', label: 'New reply' };
  if (lead.readyForReview > 0)
    return { kind: 'review', count: lead.readyForReview, trailing: count(lead.readyForReview, 'PR', 'PRs'), label: count(lead.readyForReview, 'pull request ready for review', 'pull requests ready for review') };
  if (lead.goalCompleted) return { kind: 'done', trailing: 'Done', label: 'Goal complete' };
  if (lead.goal === 'done') return { kind: 'done', label: 'Goal done' };
  return { kind: 'none', label: lead.caption };
}

/** What a fold row hides, so nothing is hidden silently: “N more · ◆ 2 · ⟳ 9 · •”. */
export interface CombinedSignal {
  readonly attention: number;
  readonly failed: number;
  readonly running: number;
  readonly unread: boolean;
}

export function combineSignals(signals: readonly LeadSignal[]): CombinedSignal {
  let attention = 0, failed = 0, running = 0, unread = false;
  for (const signal of signals) {
    const amount = signal.count ?? 1;
    if (signal.kind === 'attention') attention += amount;
    else if (signal.kind === 'failed') failed += amount;
    else if (signal.kind === 'running' || signal.kind === 'quiet') running += amount;
    else if (signal.kind === 'unread') unread = true;
  }
  return { attention, failed, running, unread };
}

export function combinedLabel(signal: CombinedSignal): string {
  return [
    signal.attention && count(signal.attention, 'needs you', 'need you'),
    signal.failed && `${signal.failed} failed`,
    signal.running && `${signal.running} working`,
    signal.unread && 'new reply',
  ].filter(Boolean).join(', ');
}

/** Tone of a progress pill: running, attention, danger, review, done (muted) or planned (dashed). */
export type LeadProgressTone = 'running' | 'attention' | 'danger' | 'review' | 'done' | 'idle' | 'planned';

export function progressTone(entry: LeadEntryView, leadTitle: string): LeadProgressTone {
  switch (entrySignal(entry, leadTitle).kind) {
    case 'attention': return 'attention';
    case 'failed': return 'danger';
    case 'running': case 'quiet': case 'asked': return 'running';
    case 'review': return 'review';
    case 'done': return 'done';
    case 'planned': return 'planned';
    default: return isEntryFinished(entry) ? 'done' : 'idle';
  }
}

export function count(amount: number, one: string, many: string): string {
  return `${amount} ${amount === 1 ? one : many}`;
}

export function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}
