/**
 * View models for what leads bring to you: decisions, their briefs, the answer
 * lifecycle and the combined Needs you list. Serializable and readonly; the
 * owner maps platform records into them (see `docs/leads-orchestration-plan.md` §4.6).
 */
import type { LeadAgentMark, LeadRef } from '../lead.models';

export type DecisionKind = 'question' | 'approval' | 'plan' | 'stuck';

export type EvidenceKind = 'file' | 'session' | 'metric' | 'pr' | 'link' | 'artefact';

export interface BriefEvidence {
  readonly kind: EvidenceKind;
  readonly label: string;
  readonly detail?: string;
  /** Opaque target the owner resolves (a path, a session turn, a URL, an artefact id). */
  readonly target?: string;
  /** Resolved against the decision's source task, never the active editor. */
  readonly resource?: { readonly taskId: number; readonly path: string }
    | { readonly taskId: number; readonly artefact: import('@elevenex/shared').TaskArtefactAddress };
}

/** A small, durable document that lets you decide without opening a session. */
export interface Brief {
  readonly id: string;
  readonly title: string;
  /** Markdown, two or three sentences: what is going on and why it is yours. */
  readonly summary: string;
  /** At most 10 items. */
  readonly evidence: readonly BriefEvidence[];
  /** A few diff or log lines, shown on demand. */
  readonly excerpt?: { readonly label: string; readonly lines: readonly string[] };
  /** What it was written from, and how long it takes to read (“From 2 sessions · 40 s read”). */
  readonly source: string;
}

export interface DecisionOption {
  /** Stable id: the answer records it, so the exact pick survives relabels and duplicates. */
  readonly id: string;
  readonly label: string;
  /** What choosing it changes, in one line. */
  readonly detail?: string;
  /** The lead's suggestion: marked, never preselected. */
  readonly suggested?: boolean;
}

/** An `approval` decision names the exact action and its target. */
export interface DecisionApproval {
  /** Effect of the engine-checked operation. Never inferred from the question. */
  readonly consequence?: string;
  readonly commit?: string;
  /** “Merge #1931 into main”. */
  readonly action: string;
  /** “3 files · checks passed”. */
  readonly summary?: string;
  /** The action-named primary button (“Merge #1931”). */
  readonly primaryLabel: string;
  /**
   * Irreversible on the default branch (merge, force-push, delete): only a
   * deliberate click on the action-named button approves; ↵ and 1 do not.
   */
  readonly deliberate: boolean;
}

/** One entry of a plan waiting for Start (Ask first). */
export interface DecisionPlanEntry {
  readonly key: string;
  readonly title: string;
  readonly brief?: string;
  /** “after 1 and 2”. */
  readonly after?: string;
}

/** Where a decision came from: the task whose agent asked, and its session at the turn. */
export interface DecisionSource {
  readonly taskId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly agent?: LeadAgentMark;
}

/** What the sidebar and the queue need about a decision; bounded, no brief. */
export interface DecisionSummary {
  readonly id: string;
  readonly kind: DecisionKind;
  readonly lead: LeadRef;
  /** One line, 300 characters at most. */
  readonly question: string;
  /** Approvals may name a task even when no agent session raised the decision. */
  readonly reviewTaskId?: string;
  readonly source?: DecisionSource;
  /** When it opened (ms since epoch); Needs you sorts by it, oldest first. */
  readonly since: number;
  /** `elevenex`: the lead didn't answer its agent within 10 minutes. */
  readonly escalatedBy?: 'lead' | 'elevenex';
  readonly version: number;
}

/** The settled answer, as recorded: the exact text you picked. */
export interface DecisionSettledAnswer {
  /** Exactly what was chosen (“Remove it now”), or the custom text. */
  readonly label: string;
  readonly note?: string;
  readonly delegated: boolean;
  readonly remember: boolean;
  readonly by?: 'user' | 'lead' | 'timeout';
  /** For `remember`: what the rule covers (“coupon migration fallbacks in this goal”). */
  readonly ruleScope?: string;
}

/** A decision with everything its card shows. */
export interface Decision extends DecisionSummary {
  /** Null while the brief is still loading or was not written. */
  readonly brief: Brief | null;
  /** `question` and `stuck`: five or fewer. */
  readonly options: readonly DecisionOption[];
  readonly approval?: DecisionApproval;
  readonly plan?: readonly DecisionPlanEntry[];
  /** Agents waiting on the answer. */
  readonly blocks: number;
  readonly state: 'open' | 'answered' | 'withdrawn';
  readonly answer?: DecisionSettledAnswer;
  readonly withdrawnReason?: string;
}

/** The exact choice, by kind. Labels travel with option ids so the record never drifts. */
export type DecisionChoice =
  | { readonly kind: 'option'; readonly optionId: string; readonly label: string }
  | { readonly kind: 'custom'; readonly text: string }
  | { readonly kind: 'approve' | 'decline' }
  | { readonly kind: 'start' }
  | { readonly kind: 'retry' };

/** What a card emits on Send or Let the lead decide. The store adds version and request id. */
export interface DecisionAnswerDraft {
  /** Null only when delegated without a suggestion. */
  readonly choice: DecisionChoice | null;
  readonly note: string;
  readonly delegated: boolean;
  readonly remember: boolean;
}

export interface DecisionAnswerIntent {
  readonly version: number;
  readonly decisionId: string;
  readonly draft: DecisionAnswerDraft;
}

/** Unfinished writing is local to one question version. It never authorizes an action. */
export interface DecisionEditorDraft {
  readonly decisionId: string;
  readonly version: number;
  readonly picked: string | null;
  readonly customText: string;
  readonly note: string;
  readonly noting: boolean;
  readonly remember: boolean;
  readonly lastSent: DecisionAnswerDraft | null;
}

export interface DecisionReviewProgress {
  readonly decisionId: number;
  readonly version: number;
  readonly viewed: number;
  readonly total: number;
  readonly head?: string | null;
}

export type DecisionPhase = 'draft' | 'saving' | 'sent' | 'acted' | 'error' | 'conflict' | 'withdrawn';

/** The answer lifecycle the owner's store tracks for one decision. */
export interface DecisionLifecycle {
  readonly phase: DecisionPhase;
  /** Saving, sent and acted: what was sent. */
  readonly answer?: DecisionSettledAnswer;
  /** Error: one line; the card keeps the draft and offers Retry. */
  readonly error?: string;
  /** Conflict: what was answered elsewhere. */
  readonly conflict?: DecisionSettledAnswer;
  readonly withdrawnReason?: string;
  /** Acted: when the lead processed it (ms). */
  readonly actedAt?: number;
}

/** A lead that stopped responding, or whose updates can't reach it. */
export interface StuckLead {
  readonly lead: LeadRef;
  readonly since: number;
  readonly reason: 'stopped' | 'delivery';
  /** Updates waiting for it. */
  readonly pendingUpdates: number;
}

export interface SourceTarget {
  readonly taskId: string;
  readonly sessionId: string;
}
