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

function terminateTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (
    child.pid === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return;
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
    if (signal === 'SIGKILL') child.kill('SIGKILL');
    return;
  }
  try {
    // Negative PID: the whole process group (git, ssh, index-pack, helpers).
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* Already exited. */
    }
  }
}

/**
 * Runs a long, progress-reporting command such as `git fetch --progress` in its
 * own process group. Any output resets the idle timer; the hard cap bounds the
 * total. Timeouts and cancellation SIGTERM the group, then SIGKILL after a
 * grace period, and settle only after the process exits.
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
    let stderr = '';
    let terminatedFor:
      | 'idle_timeout'
      | 'hard_timeout'
      | 'cancelled'
      | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const terminate = (reason: NonNullable<typeof terminatedFor>) => {
      if (terminatedFor) return;
      terminatedFor = reason;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      terminateTree(child, 'SIGTERM');
      killTimer = setTimeout(
        () => terminateTree(child, 'SIGKILL'),
        killGraceMs,
      );
      killTimer.unref();
    };
    const armIdle = () => {
      if (terminatedFor) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => terminate('idle_timeout'), idleTimeoutMs);
      idleTimer.unref();
    };
    const hardTimer = setTimeout(
      () => terminate('hard_timeout'),
      hardTimeoutMs,
    );
    hardTimer.unref();
    const onAbort = () => terminate('cancelled');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    armIdle();
    child.stdout?.on('data', armIdle);
    child.stderr?.setEncoding('utf8');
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
      clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', onAbort);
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
    child.once('close', (code, signal) => {
      // The group leader exited; stop any helper that outlived it.
      if (terminatedFor) terminateTree(child, 'SIGKILL');
      finish(code, signal);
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

/**
 * Coalesces fetches of one tracking ref per physical repository across tasks,
 * worktrees, prewarming and change review, so a slow fetch is never started
 * twice and never raced for the same ref lock.
 */
export class RemoteRefRefresher {
  private readonly inflight = new Map<string, InflightFetch>();
  private readonly succeededAt = new Map<string, number>();

  constructor(private readonly config: RemoteRefRefresherConfig = {}) {}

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

  /** Milliseconds since this process last refreshed the ref, if it did. */
  async sinceLastSuccess(
    repoPath: string,
    target: RemoteRefTarget,
  ): Promise<number | null> {
    const at = this.succeededAt.get(await this.key(repoPath, target));
    return at === undefined ? null : Date.now() - at;
  }

  async refresh(
    repoPath: string,
    target: RemoteRefTarget,
    options: RemoteRefRefreshOptions = {},
  ): Promise<void> {
    const key = await this.key(repoPath, target, options.repositoryKey);
    let entry = this.inflight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const signal = controller.signal;
      const run = this.config.run ?? runFetchProcess;
      const promise = run(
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
            ...isolateGitEnvironment(buildAugmentedEnv(process.env, repoPath)),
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
      ).then(() => {
        this.succeededAt.set(key, Date.now());
        (
          this.config.afterFetch ??
          ((repo, ref) => refreshCommitGraphAfterFetch(repo, [ref]))
        )(repoPath, target.ref);
      });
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
    if (signal.aborted) throw this.cancelled();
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
              current.controller.abort();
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
    for (const entry of this.inflight.values()) entry.controller.abort();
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
