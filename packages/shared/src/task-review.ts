import type { SessionChatChangeLine, SessionChatChangeSource } from './session-chat';

export type TaskReviewComparison = 'uncommitted' | 'last-commit' | 'branch';
export function isTaskReviewComparison(value: unknown): value is TaskReviewComparison {
  return value === 'uncommitted' || value === 'last-commit' || value === 'branch';
}
/** Only repository-relative Git paths can address a working-tree diff. */
export function isTaskReviewPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    !value.includes('\0') && !/^[a-z]:/i.test(value) &&
    value.split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}
export interface TaskReviewRead {
  readonly taskId: number;
  readonly comparison: TaskReviewComparison;
  readonly requestId: string;
  readonly offset: number;
  readonly revision?: string;
  /** Wait until everything is compared and counted. The answer may have another revision. */
  readonly exact?: boolean;
  readonly query?: string;
}
export interface TaskReviewFileRead extends Omit<TaskReviewRead, 'query' | 'exact'> {
  readonly path: string;
  readonly revision: string;
  readonly forceFileLoad?: boolean;
  readonly fileRevision?: string;
  readonly context?: TaskReviewContextRead;
}
export interface TaskReviewContextRead {
  /** Lines already visible from the chosen edge of the gap. */
  readonly skip: number;
  readonly edge: 'start' | 'end';
  readonly count: number;
}
export const TASK_REVIEW_CONTEXT_LINES = 20;
export interface TaskReviewGap {
  /** Absolute row position within the original patch. */
  readonly row: number;
  readonly count: number;
  readonly placement: 'first' | 'between' | 'last';
}
export interface TaskReviewFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: 'A' | 'M' | 'D' | 'R';
  readonly add: number;
  readonly del: number;
  readonly binary?: boolean;
  readonly large?: boolean;
  /** Its lines are not counted yet. */
  readonly uncounted?: boolean;
  readonly conflicted?: boolean;
}
export interface TaskReviewPage {
  readonly taskId: number;
  readonly comparison: TaskReviewComparison;
  readonly branch: string;
  readonly base: string | null;
  readonly head: string | null;
  readonly revision: string;
  readonly files: readonly TaskReviewFile[];
  readonly total: number;
  readonly lineTotals: { readonly add: number; readonly del: number };
  readonly offset: number;
  readonly nextOffset: number | null;
  /** Files that `lineTotals` does not have yet. */
  readonly uncounted?: number;
  /** Git is still comparing. All files are here, a renamed one under both names. */
  readonly settling?: boolean;
  /** So many files changed that none is listed. */
  readonly tooMany?: number;
}
export interface TaskReviewFilePage {
  readonly fileRevision: string;
  readonly taskId: number;
  readonly comparison: TaskReviewComparison;
  readonly revision: string;
  readonly path: string;
  readonly offset: number;
  readonly lines: readonly SessionChatChangeLine[];
  readonly nextOffset: number | null;
  readonly notice?: string;
  readonly gaps?: readonly TaskReviewGap[];
}
export interface TaskReviewWindowContext {
  readonly taskId: number;
  readonly taskName: string;
  readonly comparison: TaskReviewComparison | 'turn';
  readonly repositoryAvailable: boolean;
  readonly turn?: { readonly sessionId: number; readonly turnId: string; readonly path?: string; readonly source?: SessionChatChangeSource };
}
