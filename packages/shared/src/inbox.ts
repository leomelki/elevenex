import type { BackendResult } from './backend-client';

export type InboxState = 'active' | 'paused' | 'stopped' | 'recovery' | 'ready' | 'accepted';
export interface InboxOutcome {
  readonly id: number;
  readonly projectId: number | null;
  readonly project: string;
  readonly taskId: number;
  readonly ownerId: number;
  readonly owner: string;
  readonly role: 'main' | 'lead' | 'worker';
  readonly parentId: number | null;
  readonly title: string;
  readonly headline: string;
  readonly state: InboxState;
  readonly priority: boolean;
  readonly running: boolean;
  readonly decisions: number;
  readonly resultId: number | null;
  readonly generation: number;
  readonly revision: number;
  readonly updatedAt: number;
}
export interface InboxQuery {
  readonly attentionOnly?: boolean;
  readonly projectId?: number;
  readonly before?: number;
  readonly limit?: number;
}
export interface InboxPage {
  /** Main's synthesis-only thread needs a ready task as its host. */
  readonly mainReady?: boolean;
  readonly lead?: InboxOutcome;
  readonly main?: InboxOutcome;
  readonly items: readonly InboxOutcome[];
  readonly before: number | null;
  readonly attention: number;
  readonly ready: number;
}
export interface InboxEvent {
  readonly id: number;
  readonly kind: 'goal' | 'message' | 'correction' | 'reply' | 'activity' | 'finding' | 'decision' | 'answer' | 'result' | 'control' | 'recovery';
  readonly text: string;
  readonly authorId: number | null;
  readonly revision: number;
  readonly at: number;
  readonly sourceId: number | null;
  readonly evidence: string | null;
  readonly gaps: string | null;
  readonly candidate: string | null;
  readonly stale: boolean;
}
export interface InboxDecision {
  readonly id: number;
  readonly question: string;
  readonly choices: readonly string[];
  readonly recommendation: string;
  readonly affected: string;
}
export interface InboxDetail {
  readonly outcome: InboxOutcome;
  readonly goal: string;
  readonly brief: string;
  readonly decisions: readonly InboxDecision[];
  readonly result: InboxEvent | null;
  /** Newest first. Earlier pages never replace the current decision and result. */
  readonly events: readonly InboxEvent[];
  readonly before: number | null;
}
export interface InboxTarget {
  readonly outcomeId: number;
  readonly revision: number;
  readonly generation: number;
}
export type InboxCommand = { readonly requestId: string } & (
  | { readonly kind: 'main'; readonly text: string }
  | { readonly kind: 'new'; readonly projectId: number; readonly repoId?: number; readonly title?: string; readonly text: string }
  | (InboxTarget & (
    | { readonly kind: 'message' | 'steer'; readonly text: string; readonly resultId?: number; readonly recipientId?: number; readonly projectWide?: boolean }
    | { readonly kind: 'answer'; readonly decisionId: number; readonly text: string }
    | { readonly kind: 'pause' | 'resume' | 'stop' | 'prioritize'; readonly projectWide?: boolean }
    | { readonly kind: 'handoff' }
    | { readonly kind: 'accept'; readonly resultId: number }
  ))
);
export interface InboxReceipt {
  readonly requestId: string;
  readonly outcomeId: number;
  readonly eventId: number;
  readonly revision: number;
  readonly generation: number;
}
export interface InboxApi {
  inbox(scopeId: string, query: InboxQuery): Promise<BackendResult<InboxPage>>;
  inboxDetail(scopeId: string, outcomeId: number, before?: number): Promise<BackendResult<InboxDetail>>;
  inboxCommand(scopeId: string, command: InboxCommand): Promise<BackendResult<InboxReceipt>>;
  inboxReceipt(scopeId: string, requestId: string): Promise<BackendResult<InboxReceipt | null>>;
}
