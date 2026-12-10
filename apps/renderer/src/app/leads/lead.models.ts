/**
 * Renderer view models for leads (orchestrator agents). Owners feed readonly
 * data and handle typed intents; the lead components never access the platform.
 * The interface says “Lead”; platform contracts say `orchestrator`.
 */
import type { ProjectMark } from '../tasks/task.models';

/** How far a lead may go before asking. Stored per lead, never window-global. */
export type LeadAutonomy = 'ask' | 'auto' | 'full';

export const LEAD_AUTONOMY_LEVELS: readonly LeadAutonomy[] = ['ask', 'auto', 'full'];

export const AUTONOMY_LABELS: Readonly<Record<LeadAutonomy, string>> = {
  ask: 'Ask first',
  auto: 'Auto',
  full: 'Full auto',
};

export const AUTONOMY_DETAILS: Readonly<Record<LeadAutonomy, string>> = {
  ask: 'Shows you its plan before any task starts.',
  auto: 'Starts tasks and answers its agents. Asks before anything is pushed or leaves this machine.',
  full: 'Also pushes and opens draft pull requests. Merging always asks you.',
};

/** A lead's identity as other surfaces (decisions, Needs you) reference it. */
export interface LeadRef {
  readonly id: string;
  readonly title: string;
  readonly project?: ProjectMark;
}

/** The agent working a lead's task, as its mark and short identity. */
export interface LeadAgentMark {
  readonly harness: string;
  readonly mark: string;
  readonly label: string;
}

/** The lead itself: delivery and turn health. */
export type LeadHealth = 'ok' | 'stuck' | 'failed';

/** The goal's derived state. */
export type LeadGoalState = 'planning' | 'working' | 'waiting_on_you' | 'ready_for_review' | 'done' | 'paused' | 'closed';

/** A plan entry's stage. `ready` means a PR is open or a branch awaits review; it is never Done. */
export type LeadEntryStage =
  | 'planned'
  | 'queued'
  | 'starting'
  | 'working'
  | 'reported'
  | 'ready'
  | 'merged'
  | 'closed'
  | 'failed'
  | 'released'
  | 'cancelled';

export type LeadExecution = 'running' | 'quiet' | 'idle' | 'failed' | 'stopped';

export type LeadWaitingOn = 'none' | 'you' | 'lead' | 'task' | 'slot' | 'approval';

/** One entry of a lead's plan, in plan order. Each field is an independent fact. */
export interface LeadEntryView {
  /** Stable key chosen by the lead, unique within it. */
  readonly entryKey: string;
  readonly title: string;
  readonly stage: LeadEntryStage;
  readonly origin?: 'planned' | 'adopted';
  /** Set once started; started entries render as standard task rows. */
  readonly taskId?: string | null;
  /** One line: what the task is for. */
  readonly brief?: string;
  readonly execution?: LeadExecution;
  readonly waitingOn?: LeadWaitingOn;
  /** A reply you haven't viewed. */
  readonly unread?: boolean;
  /** Supplied words, such as “6m”. */
  readonly elapsed?: string;
  /** How long a quiet agent has had no activity, such as “14m”. */
  readonly quietFor?: string;
  /** One command running past its budget; the agent is not quiet. */
  readonly longCommand?: { readonly command: string; readonly elapsed: string };
  /** Entry keys this entry starts after. */
  readonly after?: readonly string[];
  /** Why a queued entry hasn't started, in words: “6 of 6 running”, “machine limit”. */
  readonly queueReason?: string;
  readonly agent?: LeadAgentMark;
  /** The agent's latest sentence, or the report's first line. */
  readonly line?: string;
  /** First line of the failure. */
  readonly error?: string;
  readonly branch?: string;
  readonly diff?: { readonly add: number; readonly del: number };
  /** Pull request label, such as “#1931”. */
  readonly pr?: string;
  /** Validated public link supplied by the lead's plan entry. */
  readonly prUrl?: string;
}

/** One lead in the sidebar. Summary counts come from the platform; the caption is supplied words. */
export interface LeadRowView {
  readonly id: string;
  readonly title: string;
  readonly project: ProjectMark;
  readonly health: LeadHealth;
  readonly goal: LeadGoalState;
  /** The original goal was completed; the lead can still coordinate follow-ups. */
  readonly goalCompleted?: boolean;
  /** The lead's own turn is running: its mark breathes. */
  readonly thinking: boolean;
  readonly decisions: number;
  /** Agents working, quiet ones included. */
  readonly working: number;
  readonly readyForReview: number;
  readonly unread: boolean;
  /** Count nouns: “1 decision · 2 working”, “Planning the work”, “Paused”. */
  readonly caption: string;
  /** Plan order, at most 40. Supply at least for the open and selected leads. */
  readonly entries?: readonly LeadEntryView[];
}

/** The lead's private workspace or legacy snapshot checkout. */
export interface LeadCheckoutView {
  readonly repo: string;
  readonly ref: string;
  /** Short commit, such as “3f2a1c9”. */
  readonly commit: string;
  /** Supplied words, such as “refreshed 2 min ago”. */
  readonly freshness: string;
  readonly behindBy?: number;
}

export interface LeadHeaderView {
  readonly id: string;
  readonly title: string;
  readonly project: ProjectMark;
  readonly thinking: boolean;
  readonly goalCompletion?: {
    readonly time?: string;
    readonly followUp: boolean;
  };
  readonly repository?: string;
  /** Present for leads launched with a Git snapshot on an older engine. */
  readonly checkout?: LeadCheckoutView;
  readonly entries: readonly LeadEntryView[];
  readonly autonomy: LeadAutonomy;
  readonly paused: boolean;
  readonly taskLimit: number;
  readonly rulesCount: number;
  /** Supplied words, such as “about $4.20 today”; omit when unknown. */
  readonly spend?: string;
}

export type LeadHeaderAction =
  | { readonly kind: 'rename' }
  | { readonly kind: 'autonomy'; readonly autonomy: LeadAutonomy }
  | { readonly kind: 'taskLimit' }
  | { readonly kind: 'rules' }
  | { readonly kind: 'budget' }
  | { readonly kind: 'pause' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'close' };

/** The lead as the Tasks side view needs it. */
export interface LeadTasksLead {
  readonly id: string;
  readonly title: string;
  readonly health: LeadHealth;
  /** Supplied words, such as “14:02”. */
  readonly stoppedAt?: string;
}

/** A message to an agent being sent, or one that failed. Absent once settled. */
export type LeadMessageState = 'sending' | { readonly error: string };

/** Who drives new work: you, in one task; or a lead, across several. */
export type WorkMode = 'task' | 'lead';

export function workStartLabel(mode: WorkMode): string {
  return mode === 'lead' ? 'Start lead' : 'Start task';
}

/** Merged, closed and cancelled entries fold into “N done”. */
export function isEntryFinished(entry: LeadEntryView): boolean {
  return entry.stage === 'merged' || entry.stage === 'closed' || entry.stage === 'cancelled';
}

/** Planned or queued, with no task yet. */
export function isEntryPending(entry: LeadEntryView): boolean {
  return !entry.taskId && (entry.stage === 'planned' || entry.stage === 'queued' || entry.stage === 'starting');
}
