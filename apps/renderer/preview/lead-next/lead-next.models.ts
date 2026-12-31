import type { LeadLimits } from '@elevenex/shared';

/**
 * What the new pages read on top of today's contract. In the engine each of these
 * is an optional field, so older plans and older desktops keep working.
 */

/** One outcome the person asked for. The ring has one segment for each. */
export type CheckState = 'open' | 'running' | 'passed' | 'failed';

export interface Shot { readonly src: string; readonly label: string }
/** Evidence that can be seen. Words are the last resort, not the first. */
export type Proof =
  | { readonly kind: 'shots'; readonly shots: readonly Shot[] }
  | { readonly kind: 'change'; readonly before: number; readonly after: number; readonly unit: string }
  | { readonly kind: 'count'; readonly value: string; readonly unit: string; readonly items?: readonly string[] };

export interface Check {
  readonly id: string;
  /** Up to 40 characters. */
  readonly text: string;
  readonly state: CheckState;
  readonly proof?: Proof;
  /** How it was checked: one sentence, up to 120 characters. Shown on request. */
  readonly how?: string;
  /** The log or page behind it. */
  readonly source?: string;
  /** Above one after a failure was fixed. */
  readonly tries?: number;
}

/** Something the result leaves open. It is an offer, so it always has an action. */
export interface LooseEnd {
  readonly id: string;
  readonly kind: 'untested' | 'risk';
  /** Up to 50 characters. */
  readonly text: string;
  /** What the lead is told when the person takes the offer. */
  readonly ask: string;
  readonly taken: boolean;
}

export type MomentKind = 'plan' | 'joined' | 'failed' | 'fixed' | 'passed' | 'asked' | 'added' | 'done';
/** One step of the story. The engine writes these; agents do not. */
export interface Moment {
  readonly id: string;
  readonly at: number;
  readonly kind: MomentKind;
  /** Up to 32 characters. */
  readonly text: string;
  readonly note?: string;
  readonly task?: number;
}

export type Phase = 'planning' | 'building' | 'checking' | 'fixing' | 'asking' | 'ready' | 'done' | 'paused';
export const PHASE_LABELS: Readonly<Record<Phase, string>> = {
  planning: 'Planning', building: 'Building', checking: 'Checking', fixing: 'Fixing',
  asking: 'Needs you', ready: 'Ready to try', done: 'Done', paused: 'Paused',
};
export const working = (phase: Phase): boolean => phase === 'planning' || phase === 'building' || phase === 'checking' || phase === 'fixing';

export interface GoalView {
  readonly task: number;
  readonly phase: Phase;
  /** What it amounts to, up to 60 characters. Only a finished goal has one. */
  readonly headline: string;
  readonly checks: readonly Check[];
  readonly ends: readonly LooseEnd[];
  readonly moments: readonly Moment[];
  /** Since when agents have been at it without a pause. */
  readonly since: number;
  /** Agent time until it was ready. */
  readonly minutes?: number;
  readonly diff?: { readonly added: number; readonly removed: number; readonly files: number };
  /** The visible result: what "Try it" opens. */
  readonly trial?: string;
  readonly checkedAt?: number;
  /** Since when an agent is at a task. */
  readonly started?: Readonly<Record<number, number>>;
  /** Tasks that failed and were done again by another. They count once. */
  readonly replaced?: readonly number[];
  /** No limit unless the person set one. */
  readonly limits?: Partial<Pick<LeadLimits, 'parallel' | 'assignments'>>;
}

/** Something the person said to a lead, until they have read what came back. */
export interface Talk {
  readonly id: number;
  readonly goal: number;
  readonly text: string;
  readonly at: number;
  readonly reply: string;
  readonly state: 'waiting' | 'replying' | 'answered';
  readonly doing: string;
  /** Tasks the lead created because of it. */
  readonly tasks: readonly number[];
  readonly seen: boolean;
}

export type StageState = 'done' | 'running' | 'waiting' | 'open';
export interface Stage { readonly id: string; readonly label: string; readonly state: StageState }
/** Four named steps say more than a fraction, and a second round moves back instead of looking unfinished. */
export function stagesOf(phase: Phase, checks: readonly Check[]): readonly Stage[] {
  const at = phase === 'planning' ? 0 : phase === 'checking' ? 2 : phase === 'ready' || phase === 'done' ? 4 : checks.length ? 1 : 0;
  return ['Plan', 'Build', 'Check', 'Ready'].map((label, index) => ({ id: label, label,
    state: index < at ? 'done' : index > at ? 'open' : working(phase) ? 'running' : 'waiting' }));
}

export function clock(from: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - from) / 1000)), minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + ':' + String(seconds % 60).padStart(2, '0') : Math.floor(minutes / 60) + ' h ' + String(minutes % 60).padStart(2, '0');
}
