import type { ListRange } from '@angular/cdk/collections';

export interface ViewTab {
  readonly id: string;
  readonly title: string;
  readonly tip?: string;
  readonly icon?: string;
  /** `attention` needs a decision of the person. */
  readonly status?: 'idle' | 'running' | 'serving' | 'failed' | 'attention';
  /** Accessible name for the steady `serving` dot; defaults to “Server running”. */
  readonly statusLabel?: string;
  readonly unread?: boolean;
  readonly agent?: boolean;
  readonly agentDriving?: boolean;
}

export interface BrowserTab extends ViewTab {
  readonly url?: string;
  readonly server?: string;
  readonly by?: 'agent' | 'you';
}

export type BrowserDriver = 'agent' | 'you' | 'needs';
export interface BrowserStep { readonly n: number; readonly total?: number; readonly text: string; readonly status?: 'running' | 'waiting' | 'done' | 'error' }
export interface BrowserCursor { readonly x: number; readonly y: number; readonly pulse: number }
export interface BrowserTarget {
  readonly x: number; readonly y: number; readonly w: number; readonly h: number;
  readonly label: string; readonly file?: string;
}
export interface BrowserQuestion { readonly tabId: string; readonly target: BrowserTarget; readonly text: string }

export interface TerminalTab extends ViewTab {
  readonly cmd?: string;
  readonly port?: number;
  readonly url?: string;
  readonly cwd?: string;
  readonly branch?: string;
  readonly browser?: TerminalBrowserFeedback;
}
export interface TerminalBrowserFeedback {
  readonly busy: boolean;
  readonly error: string;
  readonly url: string;
  readonly copyBusy?: boolean;
  readonly copied?: boolean;
}
export interface TerminalScript { readonly id: string; readonly name: string; readonly cmd: string }
export interface TerminalLine {
  readonly id: string;
  readonly kind: 'cmd' | 'dim' | 'ok' | 'err' | 'warn' | 'info';
  readonly text: string;
}
export interface TerminalFailure { readonly code: number; readonly cmd: string }
export interface TerminalFailureEvent { readonly tabId: string; readonly failure: TerminalFailure }

export type ChangeStatus = 'M' | 'A' | 'D' | 'R';
export type ReviewMode = 'changes' | 'full';
export interface DiffReviewViewport {
  readonly stream: ListRange;
  readonly navigator?: ListRange;
}
export interface ChangeFile {
  readonly id: string;
  readonly path: string;
  readonly repository?: string;
  readonly status: ChangeStatus;
  readonly add: number;
  readonly del: number;
  readonly oldPath?: string;
  readonly binary?: boolean;
  readonly large?: boolean;
  readonly uncounted?: boolean;
  readonly conflicted?: boolean;
  readonly viewed?: boolean;
  readonly changedSinceViewed?: boolean;
  readonly rev?: string | number;
}
export interface CodeSpan {
  readonly text: string;
  readonly token?: 'keyword' | 'string' | 'number' | 'function' | 'comment';
  readonly changed?: boolean;
}
export interface DiffLine {
  readonly id: string;
  readonly kind: 'context' | 'add' | 'del';
  readonly oldNumber?: number;
  readonly newNumber?: number;
  readonly text: string;
  readonly spans?: readonly CodeSpan[];
  readonly lint?: string;
}
export const MAX_EXPANDED_CONTEXT_LINES = 120;

export interface DiffContextGap {
  readonly row: number;
  readonly remaining: number;
  readonly placement: 'first' | 'between' | 'last';
  readonly start: readonly DiffLine[];
  readonly end: readonly DiffLine[];
  readonly pending?: 'start' | 'end';
  readonly error?: string;
}
export interface DiffGapRequest {
  readonly fileId: string;
  readonly rev?: string | number;
  readonly row: number;
  readonly action: 'start' | 'end' | 'hide';
}
export interface DiffHunk {
  readonly id: string;
  readonly heading: string;
  readonly lines: readonly DiffLine[];
  readonly gap?: DiffContextGap;
  readonly before?: number;
  readonly after?: number;
}
/** Precompute diffs outside the renderer (worker/main); never build an unbounded LCS on the UI thread. */
export interface DiffFileContent {
  readonly fileId: string;
  readonly rev?: string | number;
  readonly mode: ReviewMode;
  readonly state: 'loading' | 'ready' | 'error';
  readonly hunks?: readonly DiffHunk[];
  readonly notice?: string;
  readonly error?: string;
  /** When a full file was paginated, ask its owner for the next bounded page. */
  readonly remainingLines?: number;
  /** A paged source may know there is another page without its total line count. */
  readonly hasMoreLines?: boolean;
  readonly hasPreviousLines?: boolean;
}
export interface DiffFileRequest {
  readonly fileId: string;
  readonly rev?: string | number;
  readonly mode: ReviewMode;
  readonly reason: 'visible' | 'selected' | 'retry' | 'large' | 'deleted' | 'more' | 'previous';
}
export interface DiffContextRequest {
  readonly fileId: string;
  readonly rev?: string | number;
  readonly mode: ReviewMode;
  readonly hunkId: string;
  readonly direction: 'before' | 'after';
  readonly count: number;
}
export interface DiffComment {
  readonly fileId: string;
  readonly path: string;
  readonly rev?: string | number;
  readonly line: number;
  readonly side: 'old' | 'new';
  readonly text: string;
}

export const CHANGE_STATUS_LABEL: Readonly<Record<ChangeStatus, string>> = {
  M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed',
};

export function fileName(path: string): string { return path.split('/').at(-1) ?? path; }
export function folderName(path: string): string { return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''; }
/** Stable insertion intent; null appends without replacing concurrently opened tabs. */
export interface ViewTabMove { readonly tabId: string; readonly beforeTabId: string | null }
