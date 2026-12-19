import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  buildAugmentedEnv,
  worktreeSimpleGit,
} from '../config/system-paths.js';
import { isolateGitEnvironment } from '../config/git-environment.js';
import { refreshCommitGraphAfterFetch } from './commit-graph-refresh.js';

/**
 * Remote-tracking ref refreshes for task bases and change review.
 *
 * A single-ref fetch in a large, stale monorepo can legitimately run for
 * minutes (a day of commits in a 46k-ref repository took 81s, ~11s of it
 * before the first byte). A fixed wall-clock timeout kills such fetches every
 * time, and a killed fetch keeps nothing, so retries fail identically. Instead,
 * `git fetch --progress` keeps reporting while it works: an idle timer that any
 * output resets catches hung transports, and a generous hard cap bounds the
 * total wait.
 */

/** No output at all for this long means the transport or server is stuck.
 * Generous against the silent phases measured on large repositories (local
 * ref marking and connectivity checks took ~8s with 46k refs). */
export const FETCH_IDLE_TIMEOUT_MS = 90_000;
/** A background prewarm skips refs attempted successfully this recently. */
export const PREWARM_SUCCESS_INTERVAL_MS = 2 * 60_000;
/** Longest wait between background prewarms of a ref that keeps failing. */
export const PREWARM_MAX_BACKOFF_MS = 30 * 60_000;
/** Upper bound for a fetch that keeps reporting progress. */
export const FETCH_HARD_TIMEOUT_MS = 15 * 60_000;
/** Time git and ssh get after SIGTERM to remove lock, temp pack and `.keep` files. */
export const FETCH_KILL_GRACE_MS = 5_000;

const STDERR_TAIL_BYTES = 16 * 1024;
const DETAIL_MAX_CHARS = 4_000;
const DETAIL_MAX_LINES = 20;

export type RemoteRefFailureReason =
  | 'idle_timeout'
  | 'hard_timeout'
  | 'cancelled'
  | 'auth'
  | 'network'
  | 'missing_ref'
  | 'locked'
  | 'other';

export interface RemoteRefFailureDetail {
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** Bounded, progress-free tail of git's stderr. */
  readonly stderr: string;
  readonly lastProgress: string | null;
  readonly durationMs: number;
}

export class RemoteRefRefreshError extends Error {
  constructor(
    readonly reason: RemoteRefFailureReason,
    message: string,
    readonly detail: RemoteRefFailureDetail,
  ) {
    super(message);
    this.name = 'RemoteRefRefreshError';
  }
}

export interface FetchProcessOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly signal?: AbortSignal;
  /** Names the target in failure messages, e.g. `origin/main`. */
  readonly target?: string;
}

export interface FetchProcessResult {
  readonly durationMs: number;
}

const PROGRESS_LINE =
  /^(?:remote: )?(?:Enumerating|Counting|Compressing|Receiving|Resolving|Total|Unpacking|Checking connectivity|Updating files|Finding sources|Writing objects)\b/;

/** Strips credentials embedded in remote URLs before text is stored or logged. */
export function redactCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s'"]+@/gi, '$1***@');
}

function stderrLines(raw: string): {
  lines: string[];
  lastProgress: string | null;
} {
  const lines: string[] = [];
  let lastProgress: string | null = null;
  for (const part of redactCredentials(raw).split(/\r\n|\r|\n/)) {
    const line = part.trimEnd();
    if (!line.trim()) continue;
    if (PROGRESS_LINE.test(line)) lastProgress = line.trim();
    else lines.push(line);
  }
  return { lines, lastProgress };
}

function boundedDetail(lines: readonly string[]): string {
  const text = lines.slice(-DETAIL_MAX_LINES).join('\n');
  return text.length > DETAIL_MAX_CHARS ? text.slice(-DETAIL_MAX_CHARS) : text;
}

function seconds(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0
    ? `${ms / 60_000} min`
    : `${Math.round(ms / 1000)}s`;
}

const AUTH =
  /Permission denied \(|Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Host key verification failed|Repository not found|access denied|HTTP (?:401|403)|returned error: 40[13]|invalid credentials/i;
const NETWORK =
  /Could not resolve host|Could not resolve hostname|Connection (?:timed out|refused|reset|closed)|Network is unreachable|No route to host|Operation timed out|early EOF|unexpected disconnect|RPC failed|the remote end hung up|ssh: connect to host|Failed to connect|SSL|TLS|Broken pipe/i;
const MISSING_REF =
  /couldn't find remote ref|no such remote ref|invalid refspec/i;
const LOCKED =
  /Unable to create '.*\.lock'|cannot lock ref|unable to lock|another git process/i;

/** Classifies a finished git fetch from its exit and bounded stderr. */
export function classifyFetchFailure(input: {
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly terminatedFor?: 'idle_timeout' | 'hard_timeout' | 'cancelled';
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
  readonly target?: string;
}): { reason: RemoteRefFailureReason; message: string } {
  const { lines, lastProgress } = stderrLines(input.stderr);
  const target = input.target ?? 'the remote';
  if (input.terminatedFor === 'idle_timeout')
    return {
      reason: 'idle_timeout',
      message: `git fetch made no progress for ${seconds(input.idleTimeoutMs ?? FETCH_IDLE_TIMEOUT_MS)}${lastProgress ? ` (last: ${lastProgress})` : ''}.`,
    };
  if (input.terminatedFor === 'hard_timeout')
    return {
      reason: 'hard_timeout',
      message: `git fetch did not finish within ${seconds(input.hardTimeoutMs ?? FETCH_HARD_TIMEOUT_MS)}${lastProgress ? ` (last: ${lastProgress})` : ''}.`,
    };
  if (input.terminatedFor === 'cancelled')
    return { reason: 'cancelled', message: 'The ref refresh was cancelled.' };
  const text = lines.join('\n');
  const fatal =
    [...lines].reverse().find((line) => /^(?:fatal|error|ERROR):/.test(line)) ??
    lines[lines.length - 1];
  const suffix = fatal ? ` ${fatal.trim()}` : '';
  if (MISSING_REF.test(text))
    return {
      reason: 'missing_ref',
      message: `${target} does not exist on the remote.${suffix}`,
    };
  if (AUTH.test(text))
    return {
      reason: 'auth',
      message: `Git could not authenticate to fetch ${target}.${suffix}`,
    };
  if (LOCKED.test(text))
    return {
      reason: 'locked',
      message: `Another Git process holds a lock in this repository.${suffix}`,
    };
  if (NETWORK.test(text))
    return {
      reason: 'network',
      message: `Could not reach the remote for ${target}.${suffix}`,
    };
  if (fatal)
    return { reason: 'other', message: `git fetch failed: ${fatal.trim()}` };
  return {
    reason: 'other',
    message: input.signal
      ? `git fetch was terminated by ${input.signal}.`
      : `git fetch exited with code ${input.exitCode ?? 'unknown'}.`,
  };
}

/**
 * Fetch process groups that may still have members: added at spawn, removed
 * when a fetch settles normally or its final SIGKILL is sent. If the backend
 * exits first, the pending SIGKILL timers never fire, so the exit hook sends
 * them synchronously. Process-wide because process exit is.
 */
const liveGroups = new Set<number>();
let exitHookInstalled = false;

/** SIGKILLs every tracked fetch process group. Synchronous; safe on exit. */
export function killLiveFetchGroups(): void {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* ESRCH: the group is already gone. */
    }
  }
  liveGroups.clear();
}

function trackGroup(pid: number | undefined): void {
  if (pid === undefined || process.platform === 'win32') return;
  liveGroups.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', killLiveFetchGroups);
}

/** After the leader exits, how long helpers may keep its stdio open. */
const CLOSE_WAIT_MS = 1_000;
/** Margin after the SIGKILL escalation before settling unconditionally. */
const SETTLE_MARGIN_MS = 1_000;

/**
 * Signals the fetch's whole process group. A group outlives its leader while
 * any helper (ssh, index-pack) is alive, so this never checks whether git
 * itself has exited: that check would skip the helpers still holding a pack
 * lock or stderr open.
 */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    // taskkill also stops the transport helpers git started.
    execFile(
      'taskkill',
      [
        '/pid',
        String(child.pid),
        '/T',
        ...(signal === 'SIGKILL' ? ['/F'] : []),
      ],
      { windowsHide: true },
      () => undefined,
    );
    if (signal === 'SIGKILL' && child.exitCode === null) child.kill('SIGKILL');
    return;
  }
  try {
    // Negative PID: the group led by git (detached spawn).
    process.kill(-child.pid, signal);
  } catch {
    /* ESRCH: every member has already exited. */
  }
}

/**
 * Runs a long, progress-reporting command such as `git fetch --progress` in its
 * own process group. Any output resets the idle timer; the hard cap bounds the
 * total. Timeouts and cancellation SIGTERM the group, then always SIGKILL the
 * group after a grace period. The result settles when the leader exits (after
 * a bounded wait for its stdio), and a final safety timer settles it even if
 * no exit is ever observed.
 */
export function runFetchProcess(
  command: string,
  args: readonly string[],
  options: FetchProcessOptions,
): Promise<FetchProcessResult> {
  const idleTimeoutMs = options.idleTimeoutMs ?? FETCH_IDLE_TIMEOUT_MS;
  const hardTimeoutMs = options.hardTimeoutMs ?? FETCH_HARD_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? FETCH_KILL_GRACE_MS;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const detail = (
      exitCode: number | null,
      signal: string | null,
      stderr: string,
    ): RemoteRefFailureDetail => {
      const { lines, lastProgress } = stderrLines(stderr);
      return {
        exitCode,
        signal,
        stderr: boundedDetail(lines),
        lastProgress,
        durationMs: Date.now() - started,
      };
    };
    if (options.signal?.aborted) {
      reject(
        new RemoteRefRefreshError(
          'cancelled',
          'The ref refresh was cancelled.',
          detail(null, null, ''),
        ),
      );
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // A separate group lets termination reach ssh and index-pack too.
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      reject(
        new RemoteRefRefreshError(
          'other',
          `Could not start git fetch: ${error instanceof Error ? error.message : String(error)}`,
          detail(null, null, ''),
        ),
      );
      return;
    }
    trackGroup(child.pid);
    let stderr = '';
    let terminatedFor:
      | 'idle_timeout'
      | 'hard_timeout'
      | 'cancelled'
      | undefined;
    let exited: { code: number | null; signal: string | null } | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let safetyTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const releaseStdio = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const terminate = (reason: NonNullable<typeof terminatedFor>) => {
      if (terminatedFor || settled) return;
      terminatedFor = reason;
      clearTimeout(idleTimer);
      signalGroup(child, 'SIGTERM');
      // Escalate even if git already exited: a helper may ignore SIGTERM.
      // The timer outlives settlement on purpose and is not cleared.
      setTimeout(() => {
        signalGroup(child, 'SIGKILL');
        if (child.pid !== undefined) liveGroups.delete(child.pid);
      }, killGraceMs).unref();
      safetyTimer = setTimeout(() => {
        releaseStdio();
        finish(exited?.code ?? null, exited?.signal ?? 'SIGKILL');
      }, killGraceMs + SETTLE_MARGIN_MS);
      safetyTimer.unref();
    };
    const armIdle = () => {
      if (terminatedFor) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => terminate('idle_timeout'), idleTimeoutMs);
      idleTimer.unref();
    };
    // Kept until settlement, so it bounds the run even after termination starts.
    const hardTimer = setTimeout(
      () => terminate('hard_timeout'),
      hardTimeoutMs,
    );
    hardTimer.unref();
    const onAbort = () => terminate('cancelled');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    armIdle();
    child.stdout?.on('data', armIdle);
    child.stdout?.on('error', () => undefined);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('error', () => undefined);
    child.stderr?.on('data', (chunk: string) => {
      armIdle();
      stderr += chunk;
      if (stderr.length > STDERR_TAIL_BYTES * 2)
        stderr = stderr.slice(-STDERR_TAIL_BYTES);
    });
    const finish = (
      exitCode: number | null,
      signal: string | null,
      spawnError?: Error,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      clearTimeout(closeTimer);
      clearTimeout(safetyTimer);
      options.signal?.removeEventListener('abort', onAbort);
      // A terminated group stays tracked until its final SIGKILL is sent.
      if (!terminatedFor && child.pid !== undefined)
        liveGroups.delete(child.pid);
      if (!spawnError && !terminatedFor && exitCode === 0) {
        resolve({ durationMs: Date.now() - started });
        return;
      }
      const tail = stderr.slice(-STDERR_TAIL_BYTES);
      if (spawnError) {
        reject(
          new RemoteRefRefreshError(
            'other',
            `Could not start git fetch: ${spawnError.message}`,
            detail(exitCode, signal, tail),
          ),
        );
        return;
      }
      const { reason, message } = classifyFetchFailure({
        stderr: tail,
        exitCode,
        signal,
        terminatedFor,
        idleTimeoutMs,
        hardTimeoutMs,
        target: options.target,
      });
      reject(
        new RemoteRefRefreshError(
          reason,
          message,
          detail(exitCode, signal, tail),
        ),
      );
    };
    child.once('error', (error) => finish(null, null, error));
    child.once('exit', (code, signal) => {
      exited = { code, signal };
      // A helper that inherited stdio can keep it open after git exits.
      // Wait briefly for the remaining output, then stop reading.
      closeTimer = setTimeout(() => {
        releaseStdio();
        finish(code, signal);
      }, CLOSE_WAIT_MS);
      closeTimer.unref();
    });
    child.once('close', (code, signal) => {
      finish(exited?.code ?? code, exited?.signal ?? signal);
    });
  });
}

/** One physical repository, shared by all of its worktrees. */
export async function gitRepositoryKey(repoPath: string): Promise<string> {
  const [common, physicalPath] = await Promise.all([
    worktreeSimpleGit(repoPath).raw(['rev-parse', '--git-common-dir']),
    fs.realpath(repoPath),
  ]);
  // Git before 2.31 echoes the unsupported --path-format option as output.
  // Relative output uses the physical cwd, including through nested symlinks.
  return fs.realpath(path.resolve(physicalPath, common.replace(/\r?\n$/, '')));
}

export interface RemoteRefTarget {
  readonly remote: string;
  readonly branch: string;
  /** Fully qualified tracking ref, e.g. `refs/remotes/origin/main`. */
  readonly ref: string;
}

export interface RemoteRefRefreshOptions {
  /** Stops this caller's wait. The fetch stops once every waiting caller has. */
  readonly signal?: AbortSignal;
  /** Precomputed repository key, avoiding a rev-parse per caller. */
  readonly repositoryKey?: string;
}

interface InflightFetch {
  readonly promise: Promise<void>;
  readonly controller: AbortController;
  /** Callers that can still stop waiting; detached callers never release. */
  holders: number;
  detached: boolean;
}

export interface RemoteRefRefresherConfig {
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly run?: typeof runFetchProcess;
  readonly repositoryKey?: (repoPath: string) => Promise<string>;
  readonly afterFetch?: (repoPath: string, ref: string) => void;
}

// Limit retained cooldowns even on a long-lived engine with many ephemeral refs.
const MAX_REFRESH_HISTORY = 4096;

/**
 * Coalesces fetches of one tracking ref per physical repository across tasks,
 * worktrees, prewarming and change review, so a slow fetch is never started
 * twice and never raced for the same ref lock.
 */
export class RemoteRefRefresher {
  private epoch = 0;
  private readonly inflight = new Map<string, InflightFetch>();
  /** Stopped fetches still exiting; a fresh fetch waits for them first. */
  private readonly retiring = new Map<string, Promise<void>>();
  /** Last finished attempt per ref, used to space out background prewarms. */
  private readonly attempts = new Map<
    string,
    { readonly at: number; readonly failures: number }
  >();

  constructor(private readonly config: RemoteRefRefresherConfig = {}) {}

  private recordAttempt(key: string, success: boolean): void {
    const failures = success ? 0 : (this.attempts.get(key)?.failures ?? 0) + 1;
    this.attempts.delete(key);
    this.attempts.set(key, { at: Date.now(), failures });
    if (this.attempts.size > MAX_REFRESH_HISTORY) {
      const oldest = this.attempts.keys().next();
      if (!oldest.done) this.attempts.delete(oldest.value);
    }
  }

  /** Keys are stable across worktrees of the same repository. */
  async key(
    repoPath: string,
    target: RemoteRefTarget,
    repositoryKey?: string,
  ): Promise<string> {
    const repo =
      repositoryKey ??
      (await (this.config.repositoryKey ?? gitRepositoryKey)(repoPath));
    return `${repo}:${target.ref}`;
  }

  /**
   * Milliseconds until a background prewarm of this ref is worthwhile: zero
   * when it may start now. Any finished attempt counts, so a failing remote is
   * retried with exponential backoff instead of on every trigger.
   */
  async prewarmWaitMs(
    repoPath: string,
    target: RemoteRefTarget,
    repositoryKey?: string,
  ): Promise<number> {
    const key = await this.key(repoPath, target, repositoryKey);
    if (this.inflight.has(key) || this.retiring.has(key))
      return PREWARM_SUCCESS_INTERVAL_MS;
    const attempt = this.attempts.get(key);
    if (!attempt) return 0;
    const interval =
      attempt.failures === 0
        ? PREWARM_SUCCESS_INTERVAL_MS
        : Math.min(
            PREWARM_MAX_BACKOFF_MS,
            PREWARM_SUCCESS_INTERVAL_MS * 2 ** (attempt.failures - 1),
          );
    return Math.max(0, attempt.at + interval - Date.now());
  }

  async refresh(
    repoPath: string,
    target: RemoteRefTarget,
    options: RemoteRefRefreshOptions = {},
  ): Promise<void> {
    if (options.signal?.aborted) throw this.cancelled();
    const epoch = this.epoch;
    const key = await this.key(repoPath, target, options.repositoryKey);
    // Key discovery can outlive the last caller or a backend shutdown.
    if (epoch !== this.epoch || options.signal?.aborted) throw this.cancelled();
    let entry = this.inflight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const signal = controller.signal;
      const run = this.config.run ?? runFetchProcess;
      // Never race a stopped fetch that may still hold the ref lock.
      const previous = this.retiring.get(key) ?? Promise.resolve();
      const promise = previous
        .then(() =>
          run(
            'git',
            [
              'fetch',
              '--no-tags',
              '--progress',
              target.remote,
              `+refs/heads/${target.branch}:${target.ref}`,
            ],
            {
              cwd: repoPath,
              env: {
                ...isolateGitEnvironment(
                  buildAugmentedEnv(process.env, repoPath),
                ),
                GIT_TERMINAL_PROMPT: '0',
                GCM_INTERACTIVE: 'never',
                // Stable English messages for failure classification.
                LC_ALL: 'C',
              },
              idleTimeoutMs: this.config.idleTimeoutMs,
              hardTimeoutMs: this.config.hardTimeoutMs,
              killGraceMs: this.config.killGraceMs,
              signal,
              target: `${target.remote}/${target.branch}`,
            },
          ),
        )
        .then(
          () => {
            this.recordAttempt(key, true);
            (
              this.config.afterFetch ??
              ((repo, ref) => refreshCommitGraphAfterFetch(repo, [ref]))
            )(repoPath, target.ref);
          },
          (error: unknown) => {
            if (
              !(error instanceof RemoteRefRefreshError) ||
              error.reason !== 'cancelled'
            )
              this.recordAttempt(key, false);
            throw error;
          },
        );
      const created: InflightFetch = {
        promise,
        controller,
        holders: 0,
        detached: false,
      };
      entry = created;
      this.inflight.set(key, created);
      void promise
        .catch(() => undefined)
        .finally(() => {
          if (this.inflight.get(key) === created) this.inflight.delete(key);
        });
    }
    const current = entry;
    const signal = options.signal;
    if (!signal) {
      current.detached = true;
      return current.promise;
    }
    current.holders++;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        current.promise,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            current.holders--;
            onAbort = undefined;
            // Nobody else is waiting: stop the network work too.
            if (current.holders <= 0 && !current.detached)
              this.stop(key, current);
            reject(this.cancelled());
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
        current.holders--;
      }
    }
  }

  /** Stops every running fetch, e.g. on backend shutdown. */
  abortAll(): void {
    this.epoch++;
    for (const [key, entry] of [...this.inflight]) this.stop(key, entry);
  }

  /**
   * Stops a fetch and retires it at once, so later callers start a fresh
   * fetch (after this one exits) instead of joining a cancelled one.
   */
  private stop(key: string, entry: InflightFetch): void {
    entry.controller.abort();
    if (this.inflight.get(key) !== entry) return;
    this.inflight.delete(key);
    const exited = entry.promise.then(
      () => undefined,
      () => undefined,
    );
    this.retiring.set(key, exited);
    void exited.then(() => {
      if (this.retiring.get(key) === exited) this.retiring.delete(key);
    });
  }

  private cancelled(): RemoteRefRefreshError {
    return new RemoteRefRefreshError(
      'cancelled',
      'The ref refresh was cancelled.',
      {
        exitCode: null,
        signal: null,
        stderr: '',
        lastProgress: null,
        durationMs: 0,
      },
    );
  }
}

/** The process-wide refresher shared by task setup and change review. */
export const remoteRefRefresher = new RemoteRefRefresher();

export interface SavedRefInfo {
  readonly commit: string;
  /** Committer date of the saved commit, ISO 8601. */
  readonly committedAt: string | null;
  /** When the tracking ref was last updated locally (reflog), ISO 8601. */
  readonly fetchedAt: string | null;
}

/** The last fetched revision of a tracking ref and how old it is. */
export async function savedRefInfo(
  repoPath: string,
  ref: string,
): Promise<SavedRefInfo | null> {
  const git = worktreeSimpleGit(repoPath);
  let commit: string;
  let committedAt: string | null = null;
  try {
    const [sha, unix] = (
      await git.raw([
        'log',
        '-1',
        '--format=%H%x00%ct',
        '--end-of-options',
        ref,
        '--',
      ])
    )
      .trim()
      .split('\0');
    if (!/^[0-9a-f]{40,64}$/.test(sha ?? '')) return null;
    commit = sha;
    const seconds = Number(unix);
    if (seconds > 0) committedAt = new Date(seconds * 1000).toISOString();
  } catch {
    return null;
  }
  let fetchedAt: string | null = null;
  try {
    const selector = (
      await git.raw([
        'log',
        '-g',
        '-1',
        '--date=unix',
        '--format=%gd',
        '--end-of-options',
        ref,
        '--',
      ])
    ).trim();
    const seconds = Number(/@\{(\d+)\}$/.exec(selector)?.[1]);
    if (seconds > 0) fetchedAt = new Date(seconds * 1000).toISOString();
  } catch {
    /* Reflogs are optional. */
  }
  return { commit, committedAt, fetchedAt };
}

/** “3 hours ago”-style age for messages; `null` when unknown. */
export function describeAge(
  iso: string | null | undefined,
  now = Date.now(),
): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

/** “abc1234, fetched 19 hours ago” — names a saved base so it is never used silently. */
export function describeSavedRef(
  info: Pick<SavedRefInfo, 'commit' | 'committedAt' | 'fetchedAt'>,
  now = Date.now(),
): string {
  const fetched = describeAge(info.fetchedAt, now);
  const committed = describeAge(info.committedAt, now);
  const age = fetched
    ? `last fetched ${fetched}`
    : committed
      ? `committed ${committed}`
      : 'age unknown';
  return `${info.commit.slice(0, 7)}, ${age}`;
}
