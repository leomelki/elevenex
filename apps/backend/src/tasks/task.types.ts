export type TaskMode = 'new' | 'existing';
/** Older databases can contain directories that were never Git checkouts.
 * Leave their history untouched and keep them out of task execution and recovery. */
export const TASK_CHECKOUT_MODES = ['branch', 'snapshot'] as const;
export type TaskCheckoutMode = (typeof TASK_CHECKOUT_MODES)[number];
export type TaskState =
  | 'preparing'
  | 'ready'
  | 'failed'
  | 'finishing'
  | 'releasing'
  | 'released';

export interface TaskSetup {
  requestId: string;
  name?: string;
  branchName: string;
  mode: TaskMode;
  baseRef?: string;
  checkoutMode?: TaskCheckoutMode;
  environment?: 'automatic' | 'new' | 'existing';
  worktreeId?: number;
  confirmOverLimit?: boolean;
  confirmExternal?: boolean;
  useSavedRef?: boolean;
  /** The saved base used without a remote refresh, so its age stays visible. */
  savedBase?: {
    ref: string;
    commit: string;
    committedAt: string | null;
    fetchedAt: string | null;
  };
  // Recorded before filesystem changes so retries use the same resolved revision.
  resolvedCommit?: string;
  // New branches summarize changes since creation, also after reopening.
  contextRootRef?: string;
  branchPrepared?: boolean;
  localBranch?: string;
  preparationStage?:
    | 'refreshing_ref'
    // Checkout work is serialized per repository; another setup may hold it.
    | 'waiting_for_checkout'
    | 'preparing_checkout'
    | 'restoring_sessions';
}
