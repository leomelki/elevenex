import type { BackendResult } from './backend-client';

export interface LeadTarget { readonly task: number; readonly session: number }
export interface LeadIdentity extends LeadTarget {
  readonly project: number;
  readonly title: string;
  readonly next: string;
  readonly revision: number;
  readonly paused: boolean;
}
export interface LeadChild extends LeadTarget {
  readonly name: string;
  readonly state?: 'planned' | 'assigned' | 'returned' | 'integrated' | 'checked' | 'failed' | 'held' | 'blocked';
  readonly finished?: boolean;
  readonly replaces?: number | null;
}
/** A message to the lead, identified by its actual delivery receipt. */
export interface LeadTalk {
  readonly id: string;
  readonly item?: string | null;
  /** Number of unread answers on this goal, capped at 100. */
  readonly unread?: number;
  readonly text: string;
  readonly at: number;
  readonly state: 'waiting' | 'replying' | 'answered' | 'stopped';
  /** Delivery waits for a person to resume the conversation's queue. */
  readonly held?: boolean;
  readonly reply: string;
  readonly tasks: readonly number[];
  readonly cut?: boolean;
}
export interface ClosedGoal extends LeadTarget {
  readonly revision: number;
  readonly title: string;
  readonly project: number;
  readonly published: boolean;
}
export type LeadVerdict = 'passed' | 'failed' | 'untested';
export interface LeadImage { readonly id: string; readonly version: number; readonly label: string }
export type LeadEvidence =
  | { readonly kind: 'shots'; readonly shots: readonly LeadImage[] }
  | { readonly kind: 'change'; readonly before: number; readonly after: number; readonly unit: string }
  | { readonly kind: 'count'; readonly value: number; readonly unit: string; readonly items?: readonly string[] };
export interface LeadOpenPoint {
  readonly kind: 'untested' | 'risk';
  readonly text: string;
}
export interface LeadMoment {
  readonly revision: number;
  readonly at: number;
  readonly kind: 'plan' | 'asked' | 'decided' | 'added' | 'joined' | 'fixed' | 'passed' | 'blocked' | 'returned' | 'failed' | 'done' | 'pause' | 'closed' | 'reopened';
  readonly text: string;
  readonly task: number | null;
}
export interface DeskChoice {
  readonly id: string;
  readonly created: number;
  readonly deferred: boolean;
  readonly urgent: boolean;
  readonly blocked: number;
  readonly title: string;
  readonly reason: string;
}
/**
 * A task of `LeadCard.support` that only a person can help: its checkout could
 * not be made (`setup`), or a copy stayed open after its check, because there
 * are files in it or somebody uses it (`left`).
 */
export interface LeadTrouble {
  readonly task: number;
  /** The name of its repository. */
  readonly repo: string;
  readonly kind: 'setup' | 'left';
}
export interface LeadCard extends LeadIdentity {
  /** Available even if the project's rail page is not loaded. */
  readonly projectName?: string;
  /** Names of the repositories it works in, at most 20. The engine sends them as `repos`. */
  readonly repoNames?: readonly string[];
  readonly children: readonly LeadChild[];
  /** Open tasks nobody converses in, at most 64: its branches in other repositories and the copies for checks. */
  readonly support?: readonly number[];
  readonly troubles?: readonly LeadTrouble[];
  readonly done: number;
  readonly question: DeskChoice | null;
  readonly talks?: readonly LeadTalk[];
  readonly checks?: readonly (LeadVerdict | 'open')[];
  readonly checking?: boolean;
  readonly headline?: string;
  readonly accepted?: boolean;
  readonly stale?: boolean;
  readonly closing?: boolean;
  readonly stopped?: boolean;
}
export interface DeskRequest extends LeadChild {
  readonly project: number;
  readonly projectName: string;
}
export interface LeadPage {
  /** Older Desk engines require both parallel and assignments on start and limits. */
  readonly optionalLeadLimits?: boolean;
  readonly closed?: readonly ClosedGoal[];
  readonly started?: Readonly<Record<number, number>>;
  readonly requests?: readonly DeskRequest[];
  readonly moreRequests?: boolean;
  readonly items: readonly LeadCard[];
  /** Active decisions outside this page, and the selected task's lead. */
  readonly pinned?: readonly LeadCard[];
  /** Conversations at work anywhere in the workspace, to count those of a lead. */
  readonly running?: readonly number[];
  readonly more: boolean;
}
export interface LeadLimits {
  readonly parallel: number | null;
  readonly assignments: number | null;
  readonly integrate: boolean;
  readonly builder: string | null;
  readonly investigator: string | null;
  readonly verifier: string | null;
}
export type LeadRole = 'builder' | 'verifier' | 'investigator';
export interface LeadWorker extends LeadChild {
  readonly replaces?: number | null;
  readonly group: string;
  readonly branch: string;
  readonly role: LeadRole;
  readonly agent: string;
  readonly brief: string;
  readonly scope: readonly string[];
  readonly after: readonly number[];
  readonly state: 'planned' | 'assigned' | 'returned' | 'integrated' | 'checked' | 'failed' | 'held' | 'blocked';
  readonly note: string;
  readonly changed: number;
  readonly tip: string | null;
  /** The repository it works in. Without it, the home repository. */
  readonly repo?: number;
  readonly harness?: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  /** Why this agent, in one line. */
  readonly why?: string;
}
export interface LeadOption {
  readonly title: string;
  readonly values: readonly string[];
  readonly risk: string;
  readonly impacts: readonly { readonly task: number; readonly brief: string }[];
}
export interface LeadQuestion {
  readonly id: string;
  readonly deferred: boolean;
  readonly choice: {
    readonly title: string;
    readonly reason: string;
    readonly evidence: string;
    readonly measures: readonly string[];
    readonly options: readonly LeadOption[];
    /** For each measure, the option that does better on it, or -1. */
    readonly better?: readonly number[];
    readonly recommend: number;
    readonly waiting: string;
    readonly continues: string;
    readonly delegable: boolean;
  };
}
export interface LeadProof extends LeadTarget {
  readonly candidate: string;
  /** The other repositories this proof covers. */
  readonly candidates?: readonly { readonly repo: number; readonly candidate: string }[];
  readonly checker: string;
  readonly gaps: string;
  readonly risk: string;
  readonly undo: string;
  readonly stale: boolean;
  readonly accepted: boolean;
  readonly result?: { readonly id: string; readonly version: number; readonly title: string };
  readonly headline?: string;
  readonly checkedAt?: number;
  readonly attempts?: readonly number[];
  readonly open?: readonly LeadOpenPoint[];
  readonly checks: readonly { readonly criterion: string; readonly verdict: LeadVerdict; readonly observation: string; readonly proof?: LeadEvidence }[];
}
/** A repository of a goal, with the task that holds its combined work. */
export interface LeadRepo {
  readonly repo: number;
  readonly name: string;
  readonly path: string;
  readonly task: number;
  readonly branch: string;
  readonly candidate: string;
  readonly published?: { readonly candidate: string; readonly remote: string };
}
export interface LeadGoal extends LeadIdentity {
  /** At most 20. The first is home, whose task, branch and candidate are those of the goal. */
  readonly repos?: readonly LeadRepo[];
  readonly branch: string;
  readonly brief: string;
  readonly summary: string;
  readonly criteria: readonly string[];
  readonly limits: LeadLimits;
  readonly used: number;
  readonly candidate: string;
  readonly workers: readonly LeadWorker[];
  readonly question: LeadQuestion | null;
  readonly proof: LeadProof | null;
  readonly changes: readonly string[];
  /** When each of `changes` happened. Shorter where that is not known. */
  readonly dated?: readonly number[];
  readonly moments?: readonly LeadMoment[];
  readonly started?: number;
  readonly closed?: { readonly remote: string | null; readonly at: number };
  readonly published?: { readonly candidate: string; readonly remote: string };
  readonly canUndo: boolean;
  /** The option that `canUndo` would take back. */
  readonly chosen?: string;
}
export interface LeadLive {
  readonly session: number;
  readonly status: string;
  readonly agent: string;
  readonly harness?: string;
  /** What it is doing now, in a few words. */
  readonly doing?: string | null;
}
export interface LeadDetail {
  readonly talks?: readonly LeadTalk[];
  readonly started?: Readonly<Record<number, number>>;
  readonly remote?: string | null;
  readonly remotes?: readonly { readonly repo: number; readonly remote: string | null }[];
  readonly goal: LeadGoal;
  readonly live: readonly LeadLive[];
  readonly problem: string | null;
}
export type LeadAnswer = { readonly kind: 'option'; readonly index: number; readonly note?: string } | { readonly kind: 'custom'; readonly text: string } | { readonly kind: 'delegate' };
export type LeadCommand =
  | { readonly action: 'start'; readonly session: number; readonly brief: string; readonly limits: LeadLimits }
  | { readonly action: 'limits'; readonly limits: LeadLimits }
  | { readonly action: 'pause'; readonly paused: boolean }
  | { readonly action: 'read'; readonly prompt: string }
  | { readonly action: 'close'; readonly candidate: string; readonly remote: string | null; readonly children: readonly number[];
      /** Where the other repositories go. */
      readonly remotes?: readonly { readonly repo: number; readonly remote: string }[] }
  | { readonly action: 'reopen' }
  | { readonly action: 'decide'; readonly question: string; readonly answer: LeadAnswer }
  | { readonly action: 'defer'; readonly question: string }
  | { readonly action: 'undo' }
  | { readonly action: 'accept'; readonly candidate: string }
  | { readonly action: 'take'; readonly child: number }
  | { readonly action: 'handback'; readonly child: number; readonly note: string }
  | { readonly action: 'tell'; readonly text: string; readonly mode: 'auto' | 'queue' | 'steer'; readonly question?: string; readonly candidate?: string; readonly replyTo?: string };
export interface LeadRequest {
  readonly requestId: string;
  readonly task: number;
  readonly revision: number;
  readonly command: LeadCommand;
}
export interface LeadReceipt extends LeadTarget {
  readonly closedTasks?: readonly number[];
  readonly revision: number;
  readonly child: number | null;
  readonly prompt: string | null;
  readonly delivery: string | null;
}
export interface LeadsApi {
  workspaceLeads(scope: string, before?: number, task?: number, options?: { readonly project?: number; readonly keep?: readonly number[] }): Promise<BackendResult<LeadPage>>;
  workspaceLead(scope: string, task: number): Promise<BackendResult<LeadDetail>>;
  workspaceChangeLead(scope: string, request: LeadRequest): Promise<BackendResult<LeadReceipt>>;
}
