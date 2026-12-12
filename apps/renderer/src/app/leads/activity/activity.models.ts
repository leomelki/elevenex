/**
 * What wakes a lead and what it did about it, as the lead's chat shows them.
 * The backend marks update-started turns (`startedBy.kind = 'update'`, `notable`);
 * the owner groups consecutive silent ones into one `LeadActivity` line.
 */
import type { LeadAgentMark } from '../lead.models';

/**
 * One event in an update: an agent reported, asked, failed, went quiet or ran a
 * long command; you wrote in a led session or answered; a task changed hands.
 */
export type WakeKind =
  | 'message'
  | 'git'
  | 'reported'
  | 'asked'
  | 'failed'
  | 'quiet'
  | 'long_command'
  | 'you'
  | 'answered'
  | 'decision'
  | 'adopted'
  | 'released'
  | 'started';

export interface WakeEvent {
  readonly id: string;
  readonly kind: WakeKind;
  readonly task: { readonly taskId?: string; readonly title: string };
  /** Opens the source session at its turn. */
  readonly sessionId?: string;
  readonly agent?: LeadAgentMark;
  /** One line: the report's first sentence, the question, the failure. */
  readonly summary: string;
  /** Markdown: the full report, on demand. */
  readonly report?: string;
  /** Computed facts (“3 files +92 −12”, “14 tests pass”, “PR #1931 checks ✓”). */
  readonly facts?: readonly string[];
  /** When it happened (ms). */
  readonly at: number;
}

/** One silent update turn: what woke the lead and its one-line answer. */
export interface LeadActivityUpdate {
  readonly id: string;
  readonly events: readonly WakeEvent[];
  /** The lead's one-line answer, or what it did (“Answered E2E checkout tests”). */
  readonly answer: string;
  /** Verbs it used, counted on the collapsed line (Answered 2 · Started 1). */
  readonly actions?: readonly LeadActivityAction[];
  readonly at: number;
}

export type LeadActivityAction = 'answered' | 'started' | 'messaged' | 'stopped' | 'merged' | 'wrote_brief';
