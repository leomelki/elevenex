/** Navigation inside a task's side panel, independent of the selected conversation. */
export interface TaskToolRequest {
  readonly taskId: string;
  readonly tool: 'changes' | 'code' | 'browser' | 'terminal';
  readonly path?: string;
  readonly tabId?: string;
}

export interface TaskPeekSubject {
  readonly taskId?: string | null;
  readonly title: string;
  readonly branch?: string;
  readonly line?: string;
  readonly brief?: string;
  readonly diff?: { readonly add: number; readonly del: number };
}

export interface TaskPeek {
  readonly changes?: {
    readonly total: number;
    readonly add: number;
    readonly del: number;
    readonly guarded?: boolean;
    readonly paths: readonly string[];
  };
  readonly browser?: TaskPagePreview;
}

/** Reads a small snapshot only while a person is inspecting a task. */
export type TaskPeekProvider = (taskId: string, signal: AbortSignal) => Promise<TaskPeek>;

export interface TaskPagePreview {
  readonly tabId: string;
  readonly title: string;
  readonly address: string;
  readonly thumbnail?: string;
}

