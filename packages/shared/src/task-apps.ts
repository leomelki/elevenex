/** What an engine knows about an app that was started for a task. The task owns it; windows only look. */
export interface TaskAppRun {
  readonly id: string;
  readonly taskId: number;
  /** The conversation whose agent asked for it. */
  readonly sessionId: number | null;
  readonly name: string;
  /** The program and its arguments, exactly as they are passed on. */
  readonly command: readonly string[];
  /** Relative to the checkout. */
  readonly folder: string | null;
  readonly state: TaskAppState;
  /** What somebody has to do on the engine's machine first. */
  readonly problem: TaskAppProblem | null;
  /** Why it failed. */
  readonly detail: string | null;
  readonly exitCode: number | null;
  /** Whether it has shown a window yet, where that is known. */
  readonly window: boolean | null;
  readonly createdAt: string;
  readonly endedAt: string | null;
}

export const TASK_APP_STATES = [
  /** Waits for the person, to allow it or to prepare the machine. */
  'asking', 'starting', 'running', 'stopping',
  /** Ended by itself. */
  'exited', 'stopped', 'declined',
  /** Never ran, or its helper broke down. */
  'failed',
  /** Ended together with the engine. */
  'lost',
] as const;
export type TaskAppState = (typeof TASK_APP_STATES)[number];

export const TASK_APP_PROBLEMS = [
  'missing-helper', 'windows-session', 'windows-capture', 'macos-session', 'macos-screen-recording',
  'macos-accessibility', 'macos-desktop-connection', 'linux-display-tools',
] as const;
export type TaskAppProblem = (typeof TASK_APP_PROBLEMS)[number];

/** `again` starts one that has ended once more, `help` opens what helps with its problem on the engine's screen. */
export const TASK_APP_ACTIONS = ['allow', 'decline', 'stop', 'again', 'help'] as const;
export type TaskAppAction = (typeof TASK_APP_ACTIONS)[number];

export interface TaskAppPrinted {
  readonly text: string;
  /** Where to read on. */
  readonly next: number;
  /** There is more already. */
  readonly more: boolean;
  /** Something before this was not kept. */
  readonly gap: boolean;
}

/** Places are pixels of the picture it was done in. */
export type TaskAppInput =
  | { readonly kind: 'move'; readonly x: number; readonly y: number }
  | { readonly kind: 'down' | 'up'; readonly x: number; readonly y: number; readonly button: 0 | 1 | 2 }
  | { readonly kind: 'wheel'; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number }
  /** `letter` is what the key types, which is what shortcuts go by. */
  | { readonly kind: 'key'; readonly code: string; readonly down: boolean; readonly letter?: string }
  | { readonly kind: 'text'; readonly text: string };

/** What a window that shows an app says. The engine checks it. */
export type TaskAppSaid =
  /** This picture and all before it were painted. More follow only then. */
  | { readonly seen: number }
  /** For the windows of this scene only: a click must not land in one that took their place. */
  | { readonly scene: number; readonly input: TaskAppInput }
  /** Let go of all keys and buttons. */
  | { readonly release: true };

export const TASK_APP_SIGHTS = ['starting', 'live', 'waiting', 'locked', 'ended', 'failed'] as const;
/** What there is to see of an app. `waiting`: it has no window now. `ended`: somebody at the machine ended it. */
export type TaskAppSight = (typeof TASK_APP_SIGHTS)[number];
export const TASK_APP_REFUSALS = ['unavailable', 'permission', 'foreground', 'window'] as const;
export type TaskAppRefusal = (typeof TASK_APP_REFUSALS)[number];

export interface TaskAppPicture {
  readonly number: number;
  readonly scene: number;
  readonly width: number;
  readonly height: number;
  /** Can be shown without the ones before it. */
  readonly key: boolean;
  /** H.264, constrained baseline, as Annex B. */
  readonly data: Uint8Array;
}
export type TaskAppShown =
  | { readonly type: 'picture'; readonly picture: TaskAppPicture }
  | { readonly type: 'sight'; readonly sight: TaskAppSight; readonly detail: string | null }
  | { readonly type: 'refused'; readonly why: TaskAppRefusal };

/** The connection of one window with one app. */
export interface TaskAppView {
  send(message: TaskAppSaid): void;
  close(): void;
}

export interface TaskAppWindowContext {
  readonly taskId: number;
  readonly runId: string;
}

/** The largest picture any helper makes, with room for blocks of 16 pixels. */
export const TASK_APP_PICTURE_LIMITS = { width: 2560, height: 2560, pixels: 4_194_304 } as const;
export const TASK_APP_PICTURE_BYTES = 8 * 1024 * 1024;
