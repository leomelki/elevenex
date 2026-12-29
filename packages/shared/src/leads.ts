import type { BackendResult } from './backend-client';

export interface LeadTarget { readonly task: number; readonly session: number }
export interface LeadIdentity extends LeadTarget {
  readonly project: number;
  readonly title: string;
  readonly next: string;
  readonly revision: number;
  readonly paused: boolean;
}
export interface LeadChild extends LeadTarget { readonly name: string }
export interface DeskChoice {
  readonly id: string;
  readonly created: number;
  readonly deferred: boolean;
  readonly urgent: boolean;
  readonly blocked: number;
  readonly title: string;
  readonly reason: string;
}
export interface LeadCard extends LeadIdentity {
  readonly children: readonly LeadChild[];
  readonly done: number;
  readonly question: DeskChoice | null;
}
export interface DeskRequest extends LeadChild {
  readonly project: number;
  readonly projectName: string;
}
export interface LeadPage {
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
  readonly parallel: number;
  readonly assignments: number;
  readonly integrate: boolean;
  readonly builder: string | null;
  readonly investigator: string | null;
  readonly verifier: string | null;
}
export type LeadRole = 'builder' | 'verifier' | 'investigator';
export interface LeadWorker extends LeadChild {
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
  readonly checker: string;
  readonly gaps: string;
  readonly risk: string;
  readonly undo: string;
  readonly stale: boolean;
  readonly accepted: boolean;
  readonly result?: { readonly id: string; readonly version: number; readonly title: string };
  readonly checks: readonly { readonly criterion: string; readonly verdict: 'passed' | 'failed' | 'untested'; readonly observation: string }[];
}
export interface LeadGoal extends LeadIdentity {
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
  readonly goal: LeadGoal;
  readonly live: readonly LeadLive[];
  readonly problem: string | null;
}
export type LeadAnswer = { readonly kind: 'option'; readonly index: number; readonly note?: string } | { readonly kind: 'custom'; readonly text: string } | { readonly kind: 'delegate' };
export type LeadCommand =
  | { readonly action: 'start'; readonly session: number; readonly brief: string; readonly limits: LeadLimits }
  | { readonly action: 'limits'; readonly limits: LeadLimits }
  | { readonly action: 'pause'; readonly paused: boolean }
  | { readonly action: 'add'; readonly name: string; readonly brief: string; readonly role: LeadRole; readonly group: string; readonly after: readonly number[]; readonly scope: readonly string[]; readonly mine: boolean }
  | { readonly action: 'decide'; readonly question: string; readonly answer: LeadAnswer }
  | { readonly action: 'defer'; readonly question: string }
  | { readonly action: 'undo' }
  | { readonly action: 'accept'; readonly candidate: string }
  | { readonly action: 'take'; readonly child: number }
  | { readonly action: 'handback'; readonly child: number; readonly note: string }
  | { readonly action: 'tell'; readonly text: string; readonly mode: 'auto' | 'queue' | 'steer'; readonly question?: string; readonly candidate?: string };
export interface LeadRequest {
  readonly requestId: string;
  readonly task: number;
  readonly revision: number;
  readonly command: LeadCommand;
}
export interface LeadReceipt extends LeadTarget {
  readonly revision: number;
  readonly child: number | null;
  readonly prompt: string | null;
  readonly delivery: string | null;
}
export interface LeadsApi {
  workspaceLeads(scope: string, before?: number, task?: number): Promise<BackendResult<LeadPage>>;
  workspaceLead(scope: string, task: number): Promise<BackendResult<LeadDetail>>;
  workspaceChangeLead(scope: string, request: LeadRequest): Promise<BackendResult<LeadReceipt>>;
}
