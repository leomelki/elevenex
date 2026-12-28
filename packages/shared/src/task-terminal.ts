/**
 * Terminals of a task, as the engine describes them (`apps/engine/crates/term`).
 * Programs belong to the engine: looking at a terminal never starts or ends one.
 */
export interface TaskTerminalTarget {
  readonly taskId: number;
  readonly terminalId: number;
}
/** Names the program that was seen, not one that took its place since. */
export interface TaskTerminalProgram extends TaskTerminalTarget {
  readonly generation: string;
}
export interface TaskTerminalSize {
  readonly cols: number;
  readonly rows: number;
}
export interface TaskTerminalService {
  readonly port: number;
  /** A loopback address that reaches it. */
  readonly host: string;
  readonly protocol: 'http' | 'https';
  /** Only a path: no query, and never another host. */
  readonly path: string;
}
/** The conversation that may see a terminal, or that opened it. */
export interface TaskTerminalAgent {
  /** What the agent calls this terminal. */
  readonly handle: string;
  readonly sessionId: number;
  readonly state: 'asking' | 'starting' | 'running' | 'exited' | 'stopped' | 'declined' | 'failed' | 'lost';
  readonly keyboard: 'person' | 'agent';
  /** It is the person's own terminal. */
  readonly shared: boolean;
  /** The exact command, while the person decides about it. */
  readonly proposal: string | null;
  readonly detail: string | null;
}
export interface TaskTerminal extends TaskTerminalProgram {
  readonly id: number;
  readonly title: string;
  /** What runs in it right now, to show instead of the title. */
  readonly activity: string | null;
  readonly status: 'starting' | 'idle' | 'running' | 'serving' | 'failed' | 'exited';
  readonly alive: boolean;
  /** Where it was started, and where its shell says it is now. */
  readonly cwd: string;
  readonly currentCwd: string | null;
  readonly command: string | null;
  readonly exitCode: number | null;
  /** The first one is what the terminal is mainly about. */
  readonly services: readonly TaskTerminalService[];
  readonly canRerun: boolean;
  /** Whether its shell says where commands begin and end. */
  readonly integration: 'pending' | 'active' | 'disabled' | 'unsupported';
  /** It printed something since anybody had it on screen. */
  readonly unread: boolean;
  readonly agent: TaskTerminalAgent | null;
}
export interface TaskTerminalScript {
  readonly name: string;
  /** What it is started with. */
  readonly command: string;
}
export interface TaskTerminalList {
  readonly terminals: readonly TaskTerminal[];
  readonly limit: number;
  /** Set on Windows, whose console xterm.js has to treat in its own way. */
  readonly windowsBuild: number | null;
  readonly scripts: readonly TaskTerminalScript[];
}
/** A shell the person chose. Never interpreted by another shell. */
export interface TaskTerminalProfile {
  readonly executable: string;
  readonly args: readonly string[];
  /** `null` removes a variable. */
  readonly env: Readonly<Record<string, string | null>>;
  readonly login: boolean;
}
export interface TaskTerminalPreferences {
  readonly profile: TaskTerminalProfile | null;
  /** Whether what is typed may be drawn before the shell echoes it. */
  readonly prediction: 'auto' | 'off';
}
export interface TaskTerminalCreate {
  readonly taskId: number;
  /** Run this script of the project instead of a shell. */
  readonly script?: string;
  /** False starts the shell exactly as the person would. */
  readonly integration?: boolean;
  readonly size?: TaskTerminalSize;
  readonly profile?: TaskTerminalProfile;
}
export type TaskTerminalOperation =
  | { readonly type: 'interrupt' | 'rerun' | 'take-keyboard' | 'hand-back' | 'unshare' }
  | { readonly type: 'share'; readonly sessionId: number; readonly typing: boolean }
  /** About a command an agent asked to run. */
  | { readonly type: 'decide'; readonly allow: boolean };
export type TaskTerminalAction = TaskTerminalProgram & TaskTerminalOperation;

/** Which terminal to show, and what of it is on screen already. */
export interface TaskTerminalShown extends TaskTerminalTarget {
  readonly generation: string | null;
  /** Output up to this byte. */
  readonly after: number;
}
/** What the engine tells a view. Offsets count the bytes of output of one program. */
export type TaskTerminalFrame =
  /** `data` was printed at `size`. It is empty when only the size or the prompt is new. */
  | { readonly type: 'output'; readonly at: number; readonly size: TaskTerminalSize; readonly data: Uint8Array;
      /** Commands whose output starts within `data`: id and offset. */
      readonly commands: readonly (readonly [id: number, at: number])[];
      /** Where the prompt ends, if what is typed at it may be drawn before its echo. */
      readonly prompt: number | null }
  /** `data` clears the view and draws the terminal as it is after the output up to `at`. */
  | { readonly type: 'snapshot'; readonly at: number; readonly size: TaskTerminalSize; readonly data: Uint8Array }
  | { readonly type: 'row'; readonly row: TaskTerminal }
  /** Whether typing here reaches the program. */
  | { readonly type: 'control'; readonly writable: boolean }
  /** Input up to this one has reached the program's terminal. */
  | { readonly type: 'accepted'; readonly sequence: number }
  | { readonly type: 'refused'; readonly sequence: number; readonly code: string; readonly message: string }
  /** The terminal was closed, or its program was started anew. The last frame. */
  | { readonly type: 'closed' };
/** What a view tells the engine. */
export type TaskTerminalMessage =
  /** Everything before this offset is on screen. */
  | { readonly type: 'drawn'; readonly at: number }
  /** `sequence` counts up from 1. With `binary`, each character stands for one byte. */
  | { readonly type: 'input'; readonly sequence: number; readonly data: string; readonly binary?: true }
  /** Only the view with the focus decides on the size. */
  | { readonly type: 'resize'; readonly size: TaskTerminalSize }
  /** The person turned to this view. */
  | { readonly type: 'focus' };
/** UTF-8 bytes in one input message. */
export const TASK_TERMINAL_INPUT_BYTES = 64 * 1024;

/** One live view. The bytes pass through the main process untouched. */
export interface TaskTerminalView {
  send(message: TaskTerminalMessage): void;
  /** What was sent before still arrives. */
  close(): void;
}

/** A port of a terminal to open, never an address that a program printed. */
export interface TerminalBrowserIntent extends TaskTerminalTarget {
  readonly scopeId: string;
  readonly port: number;
}
