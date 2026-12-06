/**
 * Design-study view models for leads (orchestrator agents).
 * Preview-only: promote with the components into `src/app/leads` once the design settles.
 */
import type { ProjectMark, SessionStatus } from '../../src/app/tasks/task.models';

/** How far a lead may go before asking. */
export type LeadAutonomy = 'ask' | 'auto' | 'full';

export const AUTONOMY_LABELS: Readonly<Record<LeadAutonomy, string>> = {
  ask: 'Ask first',
  auto: 'Auto',
  full: 'Full auto',
};

export const AUTONOMY_DETAILS: Readonly<Record<LeadAutonomy, string>> = {
  ask: 'Shows you its plan and every new task before it starts.',
  auto: 'Starts tasks and answers its agents. Asks you about product calls and anything that leaves this machine.',
  full: 'Also pushes and opens pull requests. Asks only when it is stuck.',
};

/** The agent working a lead's task, as its mark and short identity. */
export interface CrewAgent {
  readonly harness: string;
  readonly mark: string;
  readonly label: string;
}

/** One task a lead started (or plans to start), seen from the lead. */
export interface LeadTask {
  readonly id: string;
  readonly title: string;
  /** The task's working session status; `queued` while it is only planned. */
  readonly status: SessionStatus;
  readonly planned?: boolean;
  /** Planned tasks: what they wait for (“after 1 and 2”). */
  readonly after?: string;
  /** One line: what the agent is doing now, or what it last reported. */
  readonly line: string;
  readonly brief?: string;
  readonly agent: CrewAgent;
  readonly branch?: string;
  readonly diff?: { readonly add: number; readonly del: number };
  readonly pr?: string;
  readonly time?: string;
  /** The session asked its lead and the lead is on it (not you). */
  readonly askedLead?: boolean;
  /**
   * You took this task over: it is yours now and lives in your Tasks. The lead
   * keeps it only as a line in its plan's record.
   */
  readonly released?: boolean;
}

export interface LeadSummary {
  readonly id: string;
  readonly title: string;
  readonly project: ProjectMark;
  /** The lead's own conversation status (thinking, new reply, done). */
  readonly status: SessionStatus;
  /** Live caption under the title. */
  readonly line: string;
  readonly decisions: number;
  readonly tasks: readonly LeadTask[];
  readonly autonomy: LeadAutonomy;
  readonly unread?: boolean;
  /** Every task reported and the lead wrote its summary: ready to close. */
  readonly finished?: boolean;
}

export type EvidenceKind = 'file' | 'session' | 'metric' | 'pr' | 'link';

export interface BriefEvidence {
  readonly kind: EvidenceKind;
  readonly label: string;
  readonly detail?: string;
}

/** A small, durable document that lets you decide without opening a session. */
export interface Brief {
  readonly id: string;
  readonly title: string;
  /** Markdown, two or three sentences: what is going on and why it is yours. */
  readonly summary: string;
  readonly evidence: readonly BriefEvidence[];
  /** Optional excerpt (a few diff or log lines). */
  readonly excerpt?: { readonly label: string; readonly lines: readonly string[] };
  /** Who wrote it and from what. */
  readonly source: string;
}

export interface DecisionOption {
  readonly label: string;
  /** What choosing it changes, in one line. */
  readonly detail?: string;
  readonly suggested?: boolean;
}

/** A question a lead brings to you, with its brief. */
export interface Decision {
  readonly id: string;
  readonly leadId: string;
  readonly leadTitle: string;
  readonly project: ProjectMark;
  /** The task whose agent raised it, if any. */
  readonly from?: { readonly title: string; readonly agent: CrewAgent };
  readonly question: string;
  readonly age: string;
  /** Agents waiting on the answer. */
  readonly blocks: number;
  readonly brief: Brief;
  readonly options: readonly DecisionOption[];
}

export interface DecisionAnswer {
  readonly choice: string;
  readonly note: string;
  /** Let the lead apply its own suggestion. */
  readonly delegated: boolean;
  /** Next time, the lead decides this kind of question itself. */
  readonly remember: boolean;
}

/** What woke a lead: an agent reported, asked, failed or went quiet; or you spoke in its session. */
export type WakeKind = 'reported' | 'asked' | 'failed' | 'quiet' | 'you' | 'handed' | 'took';

export interface WakeEvent {
  readonly id: string;
  readonly kind: WakeKind;
  readonly task: string;
  readonly agent: CrewAgent;
  readonly summary: string;
  /** Markdown: the full report, shown on demand. */
  readonly report?: string;
  readonly facts?: readonly string[];
  readonly time: string;
}
