import { accessSync, constants } from 'fs';
import { homedir } from 'os';
import { basename, join } from 'path';
import { spawn } from 'child_process';
import { Logger } from '@nestjs/common';
import simpleGit, { SimpleGit } from 'simple-git';
import { isolateGitEnvironment } from './git-environment.js';
import {
  assertSubprocessEnvironment,
  shellConfiguredSshAgentSocket,
  ShellEnvironmentProjection,
} from './subprocess-environment.js';

import { shellEnvironmentOptions } from './shell-environment-options.js';
import { BinaryPathResolver } from './binary-paths.js';
import { AccountShellLookup } from './account-shell.js';
import { ShellRefreshQueue } from './shell-refresh-queue.js';
import { readRegisteredPath, supplementWindowsPath } from './windows-path.js';

const logger = new Logger('SystemPaths');
const IS_WINDOWS = process.platform === 'win32';
const PATH_DELIMITER = IS_WINDOWS ? ';' : ':';
const FNM_MULTISHELL_BIN = IS_WINDOWS
  ? /(?:^|[/\\])fnm_multishells[/\\][^/\\]+[/\\]?$/i
  : /(?:^|[/\\])fnm_multishells[/\\][^/\\]+[/\\]bin[/\\]?$/;

// The remote and embedded runtimes ship their own Node build and are launched
// through an absolute path to it, so `node` itself never lands on PATH. Tools
// installed as npm shims (`#!/usr/bin/env node`) then fail to spawn on hosts
// with no system Node — the shim exits 127 before reading a byte of stdin.
// Expose the bundled runtime's bin directory so those shims resolve. Callers
// append it last, so any user- or project-managed Node still wins.
function resolveBundledNodeBinPath(): string | null {
  const runtimeRoot = process.env.ELEVENEX_BACKEND_RUNTIME_ROOT?.trim();
  if (!runtimeRoot) return null;
  const binDir = IS_WINDOWS
    ? join(runtimeRoot, 'node')
    : join(runtimeRoot, 'node', 'bin');
  try {
    accessSync(join(binDir, IS_WINDOWS ? 'node.exe' : 'node'), constants.X_OK);
    return binDir;
  } catch {
    return null;
  }
}

// When the packaged Electron app is launched from Finder/DMG, macOS hands it
// a stripped PATH (`/usr/bin:/bin:/usr/sbin:/sbin`) because no shell rc files
// are sourced. User-installed CLIs (tmux from Homebrew, claude/plannotator
// from ~/.local/bin) are then unreachable. These directories cover the common
// install locations and supplement that stripped PATH. Append them after the
// effective inherited/login-shell PATH so they never override its ordering
// when we spawn child processes or resolve external binaries.
export const COMMON_BINARY_PATHS: readonly string[] = (() => {
  const paths: string[] = [];
  const bundledNodeBinPath = resolveBundledNodeBinPath();
  if (IS_WINDOWS) {
    if (bundledNodeBinPath) paths.push(bundledNodeBinPath);
    return paths;
  }
  if (process.platform === 'darwin') paths.push('/opt/homebrew/bin');
  paths.push(
    '/usr/local/bin',
    join(homedir(), '.local', 'bin'),
    '/usr/bin',
    '/bin',
  );
  if (bundledNodeBinPath) paths.push(bundledNodeBinPath);
  return paths;
})();

// Marker emitted just before `env` output so we can robustly skip any noise
// rc files print at startup (compinit warnings, "Last login: …", banners,
// version-check notices, …).
const ENV_BOUNDARY = '>>>ELEVENEX_ENV_BOUNDARY<<<';
const ENV_END_BOUNDARY = '>>>ELEVENEX_ENV_END<<<';

const REFRESH_THROTTLE_MS = 60_000;
const shellOptions = shellEnvironmentOptions(process.env);
const SHELL_OUTPUT_MAX_BYTES = 1024 * 1024;
const accountShell = new AccountShellLookup(shellOptions.captureTimeoutMs);
let pathMemo:
  | { readonly inputs: readonly string[]; readonly result: string }
  | undefined;

// Cached login-shell env. Populated via async `refreshLoginShellEnv()`.
// Mutated through the helpers below; not exported directly so all access goes
// through `getCachedShellEnv()`.
let _shellEnvCache: NodeJS.ProcessEnv | null = null;
const shellProjection = new ShellEnvironmentProjection();
let _lastRefreshAt = Number.NEGATIVE_INFINITY;
let shellEnvironmentDisposed = false;
// An installer can move Claude out of WinGet while the daemon still has
// its old PATH. Only probe native Claude executables, without extending
// the search path for unrelated commands or child processes.
const binaryFallbacks = new Map<string, readonly string[]>();
if (IS_WINDOWS) {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  binaryFallbacks.set('claude', [
    join(homedir(), '.local', 'bin', 'claude.exe'),
    join(programFiles, 'Claude Code', 'claude.exe'),
  ]);
}
const binaryResolver = new BinaryPathResolver(
  () => ({
    path: buildAugmentedPath(),
    extensions: IS_WINDOWS ? process.env.PATHEXT : undefined,
  }),
  IS_WINDOWS,
  binaryFallbacks,
);

// Per-cwd login-shell env cache. Some users wire version managers (nvm/fnm/
// rbenv/…) into their rc files via `chpwd` hooks that read `.nvmrc`/`.tool-
// versions` from the shell's startup directory. The global cache above is
// captured with no cwd so it picks up whatever default version the shell
// resolves at the user's $HOME — which is wrong for repos that pin a
// different version. We therefore keep a per-cwd cache, populated on demand
// when a spawn site provides a `cwd`. LRU-bounded so a backend tracking
// hundreds of worktrees doesn't grow unbounded.

type CwdEnvEntry = {
  env: NodeJS.ProcessEnv;
  bytes: number;
  captured: boolean;
  attempted: boolean;
  lastRefreshAt: number;
  lastRefreshAttemptAt: number;
};
const _cwdEnvCache = new Map<string, CwdEnvEntry>();
let cwdCacheBytes = 0;
const shellRefreshes = new ShellRefreshQueue(
  shellOptions,
  async (cwd, signal) => {
    const entry = cwd === undefined ? undefined : _cwdEnvCache.get(cwd);
    if (cwd === undefined) _lastRefreshAt = Date.now();
    else if (entry) {
      entry.lastRefreshAttemptAt = Date.now();
      entry.attempted = true;
    }
    if (IS_WINDOWS) {
      try {
        const registered = await readRegisteredPath(signal);
        if (signal.aborted) return null;
        // Rebuild only our additions, retaining launcher and application paths.
        // A failed read must leave the last usable PATH in place.
        const baseline = shellProjection.baseline(process.env);
        const next = { ...baseline };
        supplementWindowsPath(next, registered);
        if (getPathEnvValue(next) !== getPathEnvValue(process.env)) {
          shellProjection.apply(process.env, baseline, next);
        }
        // A new executable can appear earlier on an unchanged PATH.
        binaryResolver.clear();
        // Windows has no login exports to merge into custom environments.
        _shellEnvCache = {};
        return _shellEnvCache;
      } catch {
        if (!signal.aborted)
          logger.warn(
            'Could not refresh Windows PATH. Keeping the current PATH.',
          );
        return null;
      }
    }
    const parsed = await runLoginShell(cwd, signal);
    if (!parsed || signal.aborted) return null;
    const now = Date.now();
    if (cwd === undefined) {
      try {
        applyShellEnvToProcess(parsed);
        _shellEnvCache = parsed;
        _lastRefreshAt = now;
        binaryResolver.clear();
      } catch (error) {
        logger.warn(
          `async shell-env projection rejected: ${error instanceof Error ? error.message : 'invalid environment'}`,
        );
        return null;
      }
    } else {
      // Never recreate evicted entries. Coalesced callers still receive their
      // capture directly, including when the LRU churns while they wait.
      const current = _cwdEnvCache.get(cwd);
      if (current)
        touchCwdLru(cwd, {
          ...current,
          env: parsed,
          captured: true,
          bytes: Buffer.byteLength(JSON.stringify(parsed)),
          lastRefreshAt: now,
          lastRefreshAttemptAt: now,
        });
    }
    return parsed;
  },
);

/** Application shutdown owns captures, queue timers and retained environments. */
export function disposeShellEnvironment(): void {
  shellEnvironmentDisposed = true;
  shellRefreshes.dispose();
  accountShell.dispose();
  _cwdEnvCache.clear();
  cwdCacheBytes = 0;
  pathMemo = undefined;
  _shellEnvCache = null;
  binaryResolver.clear();
}

function getMinimalBootPath(): string {
  const parts = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin'];
  if (process.platform === 'darwin') parts.push('/opt/homebrew/bin');
  return parts.join(PATH_DELIMITER);
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  if (!IS_WINDOWS) return 'PATH';
  if (env.PATH !== undefined) return 'PATH';
  if (env.Path !== undefined) return 'Path';
  if (env.path !== undefined) return 'path';
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
}

function getPathEnvValue(env: NodeJS.ProcessEnv): string {
  return env[getPathEnvKey(env)] || '';
}

function withNormalizedPathEnv(
  env: NodeJS.ProcessEnv,
  combinedPath: string,
  pathKey = getPathEnvKey(env),
): NodeJS.ProcessEnv {
  const normalized = { ...env, [pathKey]: combinedPath };
  if (IS_WINDOWS) {
    for (const key of Object.keys(normalized)) {
      if (key !== pathKey && key.toLowerCase() === 'path') delete normalized[key];
    }
  }
  return normalized;
}

// Vars that describe the shell's own runtime state — they should not leak
// from a previous shell session into a fresh one. zsh recomputes them from
// the spawn `cwd` and shell lineage. Forwarding stale values would shadow
// what the new shell wants to set.
const PER_SHELL_INSTANCE_KEYS = new Set([
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
  'FNM_MULTISHELL_PATH',
  'NVM_BIN',
  'NVM_INC',
]);

// Baseline env to spawn a login shell with.
//
// - Global load (no cwd): preserve launch/application inputs, remove our old
//   projection and transient shell state, and start PATH from a clean baseline.
// - Per-cwd load: inherit the global cache's env so the worktree-local shell
//   starts from the same baseline as the user's interactive session. This is
//   what makes the system general: anything an rc file sets up — version
//   managers (nvm, fnm, pyenv, rbenv, asdf, mise, volta), direnv hooks,
//   project exports, locale, custom env — flows into per-cwd loads, and the
//   worktree's chpwd hooks layer cwd-specific overrides on top.
function getShellBaselineEnv(forCwdLoad: boolean): NodeJS.ProcessEnv {
  // Shells do not reliably reconstruct HOME (bash leaves it unset). Version
  // managers and native CLI installers use it in rc files, especially when
  // SSH starts the backend with a minimal PATH. Preserve arbitrary startup
  // inputs (HOME, XDG, NVM_DIR, company bootstrap settings), not our previous
  // shell's growing projection or transient version-manager state.
  const inherited = shellProjection.baseline(process.env);
  const baseline: NodeJS.ProcessEnv = {
    ...(forCwdLoad ? _shellEnvCache : {}),
    ...inherited,
    HOME: inherited.HOME || homedir(),
    SHELL: getUserShell(inherited),
    PATH: (forCwdLoad && _shellEnvCache?.PATH) || getMinimalBootPath(),
  };
  for (const key of PER_SHELL_INSTANCE_KEYS) delete baseline[key];
  baseline.PS1 = '';
  return baseline;
}

function getUserShell(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SHELL?.trim()) return env.SHELL.trim();
  return accountShell.sync();
}

function parseEnvOutput(raw: string): NodeJS.ProcessEnv {
  // Strip anything before our sentinel so chatty rc files (echo, banners,
  // compinit warnings) can't corrupt parsing. Without the sentinel the shell
  // never reached our capture command; rc-file chatter is not an environment.
  const idx = raw.indexOf(ENV_BOUNDARY);
  if (idx === -1) return {};
  const start = idx + ENV_BOUNDARY.length;
  // Login shells can print from logout hooks too. A NUL-prefixed end marker
  // cannot occur inside an environment value, so isolate the complete dump.
  const end = raw.indexOf(`\0${ENV_END_BOUNDARY}`, start);
  if (end === -1) return {};
  const envText = raw.slice(start, end + 1);

  const parsed: NodeJS.ProcessEnv = {};
  for (const line of envText.split('\0')) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    // Values can contain newlines and '='. NUL is the only unambiguous entry
    // separator; reject malformed keys without modifying valid values.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    parsed[key] = line.slice(eq + 1);
  }
  return parsed;
}

// Tag to prefix all log lines for this scope so they're greppable in tail
// output (`grep system-paths` filters everything related to env capture).
const cwdTag = (cwd?: string) => (cwd ? `cwd=${cwd}` : 'cwd=<global>');

// Single async helper used by both initial warm-up and runtime refresh.
// Returns null if the shell failed to produce any usable env. When `cwd` is
// provided, the shell starts in that directory so chpwd-style hooks (nvm,
// fnm, direnv) resolve the project-local version.
function runLoginShell(
  cwd: string | undefined,
  signal: AbortSignal,
  startedAt = performance.now(),
): Promise<NodeJS.ProcessEnv | null> {
  // SHELL is normally supplied by SSH/login. NSS may consult a remote directory
  // service when it is absent, so isolate that lookup from the main event loop.
  const inherited = shellProjection.baseline(process.env);
  if (!inherited.SHELL?.trim() && !accountShell.cached)
    return accountShell
      .read()
      .then(() =>
        signal.aborted ? null : runLoginShell(cwd, signal, startedAt),
      );
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let child: ReturnType<typeof spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const env = getShellBaselineEnv(cwd !== undefined);
    const shell = env.SHELL ?? getUserShell();
    const remainingMs =
      shellOptions.captureTimeoutMs - (performance.now() - startedAt);
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (err && child?.pid && child.pid > 0) {
        // POSIX captures have their own session/process group. Never signal
        // the backend's group, and kill rc descendants even if they hold the
        // stdout pipe open after the shell exits. No shell-based PID lookup.
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            process.kill(child.pid, 'SIGKILL');
          } catch {
            // Already exited (or could not be spawned).
          }
        }
      }
      child?.removeListener('close', onClose);
      child?.removeListener('exit', onExit);
      child?.removeListener('error', onError);
      child?.stdout?.removeListener('data', onData);
      child?.stdout?.removeListener('error', onError);
      child?.stdout?.destroy();
      const elapsed = performance.now() - startedAt;
      if (err) {
        logger.warn(
          `async shell-env load failed (${cwdTag(cwd)} elapsed=${elapsed}ms): ${err.message}`,
        );
        resolve(null);
        return;
      }
      // Decode once so UTF-8 values split across chunks remain intact.
      const parsed = parseEnvOutput(Buffer.concat(chunks).toString('utf8'));
      if (!parsed.PATH?.trim()) {
        logger.warn(
          `async shell-env load produced no usable PATH (${cwdTag(cwd)} shell=${shell} elapsed=${elapsed}ms)`,
        );
        resolve(null);
        return;
      }
      try {
        assertSubprocessEnvironment(parsed);
      } catch (error) {
        logger.warn(
          `async shell-env capture rejected (${cwdTag(cwd)}): ${error instanceof Error ? error.message : 'invalid environment'}`,
        );
        resolve(null);
        return;
      }
      logger.log(
        `async shell-env loaded (${cwdTag(cwd)} keys=${Object.keys(parsed).length} elapsed=${elapsed}ms)`,
      );
      resolve(parsed);
    };
    const onAbort = () => finish(new Error('shell capture cancelled'));
    const onError = (err: Error) => finish(err);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(
        code === 0 && !signal
          ? undefined
          : new Error(`shell exited (${signal ?? code})`),
      );
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code !== 0 || signal) onClose(code, signal);
    };
    const onData = (data: Buffer) => {
      outputBytes += data.length;
      if (outputBytes > SHELL_OUTPUT_MAX_BYTES) {
        finish(new Error('shell output exceeded capture limit'));
        return;
      }
      chunks.push(data);
    };
    try {
      if (signal.aborted) {
        onAbort();
        return;
      }
      if (remainingMs <= 0) {
        finish(new Error('shell capture timed out'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      assertSubprocessEnvironment(env);
      // Interactive + login sources version-manager hooks in rc files.
      child = spawn(
        shell,
        [
          '-i',
          '-l',
          '-c',
          `printf '%s' '${ENV_BOUNDARY}'; /usr/bin/env -0 && printf '%s' '${ENV_END_BOUNDARY}'`,
        ],
        {
          env,
          stdio: ['ignore', 'pipe', 'ignore'],
          cwd: cwd ?? env.HOME,
          detached: true,
        },
      );
      child.stdout?.on('data', onData);
      child.stdout?.once('error', onError);
      child.once('close', onClose);
      child.once('exit', onExit);
      child.once('error', onError);
      // Settle at the deadline without waiting for close: descendants may
      // keep stdio open, or a failed kill may never produce another event.
      timer = setTimeout(
        () => finish(new Error('shell capture timed out')),
        remainingMs,
      );
      timer.unref();
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function getCachedShellEnv(): NodeJS.ProcessEnv {
  return _shellEnvCache ?? {};
}

// Project the augmented shell-env baseline onto `process.env` itself so that
// any child process spawned with default env (simple-git, libraries that don't
// accept an env override, etc.) inherits the correct PATH and locale. Without
// this, every spawn site would have to remember to pass `buildAugmentedEnv()`
// — auditing all of them is a losing battle. Mutating process.env is normal
// Node practice and what every shell integration ultimately does.
//
// Rules:
//   - Remove our previous projection before merging the next capture, rather
//     than accumulating obsolete shell variables and version-manager paths.
//   - Other keys are added only if missing — we never clobber a value the
//     app deliberately set (e.g. `process.env.GIT_OPTIONAL_LOCKS = '0'` in
//     main.ts) or that the user passed via systemd/launchd/CLI.
function applyShellEnvToProcess(shellEnv: NodeJS.ProcessEnv): void {
  const baseline = shellProjection.baseline(process.env);
  const next = { ...baseline };
  next.PATH = buildAugmentedPath(baseline.PATH || '', shellEnv.PATH || '');

  for (const [key, value] of Object.entries(shellEnv)) {
    if (key === 'PATH' || value === undefined) continue;
    if (next[key] === undefined) {
      next[key] = value;
    }
  }
  const shellAgent = shellConfiguredSshAgentSocket(baseline, shellEnv);
  if (shellAgent !== undefined) next.SSH_AUTH_SOCK = shellAgent;

  shellProjection.apply(process.env, baseline, ensureUtf8Locale(next));
}

// Mark a per-cwd entry as recently used and evict the oldest if we exceed the
// LRU bound. JavaScript `Map` preserves insertion order, so re-inserting a key
// promotes it to the most-recent slot. Eviction drops queued background work;
// running captures remain coalesced but cannot repopulate an evicted entry.
function touchCwdLru(cwd: string, entry: CwdEnvEntry): void {
  const previous = _cwdEnvCache.get(cwd);
  if (previous) {
    cwdCacheBytes -= previous.bytes;
    _cwdEnvCache.delete(cwd);
  }
  _cwdEnvCache.set(cwd, entry);
  cwdCacheBytes += entry.bytes;
  while (
    _cwdEnvCache.size > shellOptions.cacheEntries ||
    cwdCacheBytes > shellOptions.cacheBytes
  ) {
    const oldest = _cwdEnvCache.entries().next();
    if (oldest.done) break;
    const [evictKey, evicted] = oldest.value;
    _cwdEnvCache.delete(evictKey);
    cwdCacheBytes -= evicted.bytes;
    shellRefreshes.dropOptional(evictKey);
  }
}

// Async refresh of a single per-cwd entry. De-duplicated so concurrent callers
// share one shell startup. Refreshes overwrite the cached entry on success;
// failures keep the existing entry untouched.
function refreshCwdEnvAsync(
  cwd: string,
  attemptedAt = Date.now(),
  required = false,
): Promise<NodeJS.ProcessEnv | null> {
  const entry = _cwdEnvCache.get(cwd) ?? {
    env: getCachedShellEnv(),
    bytes: 0,
    captured: false,
    attempted: false,
    lastRefreshAt: attemptedAt,
    lastRefreshAttemptAt: attemptedAt,
  };
  entry.lastRefreshAttemptAt = attemptedAt;
  touchCwdLru(cwd, entry);
  return shellRefreshes.request(cwd, required);
}

// Returns the shell env for `cwd`, never blocking the event loop. Cold misses
// use the global shell env immediately and warm the per-cwd cache in the
// background. This may make the first command in a brand-new worktree use the
// global PATH, but it prevents one slow rc file from freezing websocket
// heartbeats and unrelated requests.
function getCwdEnv(cwd: string): NodeJS.ProcessEnv {
  if (IS_WINDOWS) {
    return getCachedShellEnv();
  }

  const existing = _cwdEnvCache.get(cwd);
  const now = Date.now();
  if (existing) {
    touchCwdLru(cwd, existing);
    const ageMs = now - existing.lastRefreshAt;
    if (ageMs < 0 || ageMs > REFRESH_THROTTLE_MS) {
      const attemptAgeMs = now - existing.lastRefreshAttemptAt;
      if (
        !shellRefreshes.has(cwd) &&
        (attemptAgeMs < 0 || attemptAgeMs > REFRESH_THROTTLE_MS)
      ) {
        void refreshCwdEnvAsync(cwd, now);
      }
    }
    return existing.env;
  }

  const fallbackEnv = getCachedShellEnv();
  void refreshCwdEnvAsync(cwd, now);
  return fallbackEnv;
}

// Bootstrap, scheduled and manual refreshes bypass the cold-read throttle.
// All callers join an existing capture, even when forced.
export function refreshLoginShellEnv(
  force = false,
  maxAgeMs = REFRESH_THROTTLE_MS,
): Promise<void> {
  const now = Date.now();
  if (shellRefreshes.has(undefined)) {
    return shellRefreshes.request().then(() => undefined);
  }
  if (!force && now >= _lastRefreshAt && now - _lastRefreshAt < maxAgeMs) {
    return Promise.resolve();
  }

  // Throttle failed attempts too, so a broken shell cannot cause a spawn loop.
  _lastRefreshAt = now;

  return shellRefreshes.request().then(() => undefined);
}

/** Re-resolve installations after a user updates or installs an agent CLI. */
export function clearBinaryPathCache(): void {
  binaryResolver.clear();
}

export function findBinary(name: string): string | null {
  return binaryResolver.find(name);
}

export function findBinaryAsync(name: string): Promise<string | null> {
  return binaryResolver.findAsync(name);
}

// Node >= 18.20 / 20.12 refuses to spawn `.cmd`/`.bat` files unless
// `shell: true` is set (the CVE-2024-27980 mitigation). Version managers ship
// CLIs as batch shims on Windows — Volta, scoop, and npm all install `foo.cmd`
// rather than a `foo.exe` — so a binary resolved from PATH is frequently a
// batch file. For those we must spawn through the shell, and we pre-quote the
// command so a path containing spaces still launches (Node adds the outer
// quoting cmd.exe needs when `shell` is set).
//
// Returns the command string to pass to `spawn`/`execFile` plus the `shell`
// value to merge into their options. Callers keep their options object literal
// inline so contextual typing of `stdio`/`encoding` is preserved. Non-Windows
// callers and real executables get the command unchanged with `shell: false`.
export function buildSpawnCommand(command: string): {
  command: string;
  shell: boolean;
} {
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(command)) {
    return { command: `"${command}"`, shell: true };
  }
  return { command, shell: false };
}

export function buildAugmentedPath(
  basePath: string = getPathEnvValue(process.env),
  ...extraPaths: string[]
): string {
  // A one-entry memo avoids rebuilding the same PATH for bursts of warm reads.
  // No environment objects are retained, so caller exports are always reread.
  const inputs = [basePath, ...extraPaths];
  if (
    pathMemo?.inputs.length === inputs.length &&
    inputs.every((value, index) => value === pathMemo?.inputs[index])
  )
    return pathMemo.result;
  const seen = new Set<string>();
  const parts: string[] = [];
  let hasFnmMultishell = false;

  const addPart = (part: string) => {
    // fnm allocates a new multishell directory on each login-shell capture.
    // Exact deduplication alone lets thousands of obsolete bins accumulate in
    // a long-lived backend's PATH until even `git status` fails with E2BIG.
    // Retain the first (highest-priority) fnm bin, just as PATH resolution does.
    if (FNM_MULTISHELL_BIN.test(part)) {
      if (hasFnmMultishell) return;
      hasFnmMultishell = true;
    }
    if (part && !seen.has(part)) {
      seen.add(part);
      parts.push(part);
    }
  };

  for (const source of inputs) {
    for (const part of source.split(PATH_DELIMITER)) {
      addPart(part);
    }
  }
  for (const part of COMMON_BINARY_PATHS) {
    addPart(part);
  }

  const result = parts.join(PATH_DELIMITER);
  pathMemo = { inputs, result };
  return result;
}

// macOS Electron apps launched from Finder/DMG inherit no shell env, so
// LANG / LC_* are unset. Claude Code and other CLIs then fall back to the
// POSIX (ASCII) locale and render multibyte UTF-8 glyphs as `_` or `?`.
// Ensure a UTF-8 locale is always present.
function ensureUtf8Locale(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const isUtf8 = (value: string | undefined) =>
    typeof value === 'string' && /utf-?8/i.test(value);

  if (isUtf8(env.LC_ALL) || isUtf8(env.LANG) || isUtf8(env.LC_CTYPE)) {
    return env;
  }

  const fallback = 'en_US.UTF-8';
  return {
    ...env,
    LANG: env.LANG || fallback,
    LC_CTYPE: env.LC_CTYPE || fallback,
  };
}

// Convenience wrapper around `simpleGit(worktreePath)` that overrides the
// default `process.env` baseline with the per-cwd login-shell env. Use this
// everywhere we run git inside a worktree — git invokes hooks (husky,
// lint-staged, pre-commit) that often shell out to `node`, and process.env
// has been globally augmented with the user's *default* nvm/fnm version,
// not the one the worktree pins via `.nvmrc`. Without the override, hooks
// resolve to the wrong node and bail or behave inconsistently.
//
// `options.config` adds per-invocation `-c key=value` overrides on top of the
// defaults below, without touching the repository's config.
export function worktreeSimpleGit(
  worktreePath: string,
  options: { readOnly?: boolean; config?: readonly string[] } = {},
): SimpleGit {
  const env = isolateGitEnvironment(
    buildAugmentedEnv(process.env, worktreePath),
  );
  delete env.GIT_PAGER;
  delete env.PAGER;
  // Gitlinks can point to nested worktrees as well as submodules. Changes
  // inside them cannot be committed by the parent repository; only a change
  // to the recorded commit can. Keep status, diffs, and fingerprints aligned
  // without scanning their contents or changing the repository's config.
  const controller = options.readOnly ? new AbortController() : null;
  if (options.readOnly) {
    env.GIT_OPTIONAL_LOCKS = '0';
    env.GIT_NO_LAZY_FETCH = '1';
  }
  const client = simpleGit(worktreePath, {
    config: ['diff.ignoreSubmodules=dirty', ...(options.config ?? [])],
    ...(controller
      ? { abort: controller.signal, timeout: { block: 15_000 } }
      : {}),
  }).env(env);
  if (controller)
    client.outputHandler((_command, stdout, stderr) => {
      let bytes = 0;
      const timer = setTimeout(() => controller.abort(), 15_000);
      timer.unref();
      stdout.once('close', () => clearTimeout(timer));
      const account = (chunk: Buffer | string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 16 * 1024 * 1024) controller.abort();
      };
      stdout.on('data', account);
      stderr.on('data', account);
    });
  return client;
}

// POSIX-compliant single-quote shell escape. Wraps the value in single quotes
// and escapes any embedded single quote with the standard `'\''` sequence.
// Safe to inline inside another double-quoted shell context (sh leaves single
// quotes alone when they appear inside double quotes).
function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// Critical env vars that must reach the actual command spawned inside a tmux
// session. The tmux *server* captures its env at startup and shares it with
// every session it creates; new sessions inherit the server's stale env, not
// the env we pass to the tmux *client*. Inlining these as
// `KEY=value cmd` shell prefixes is the simplest way to override per-command.
//
// PATH covers binary resolution (the actual reported bug — wrong `node`).
// Locale vars keep multibyte UTF-8 rendering correct.
const TMUX_INLINE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE'] as const;

type TmuxInlineEnvOptions =
  | readonly string[]
  | {
      mode?: 'critical' | 'full';
      extraKeys?: readonly string[];
    };

function isTmuxInlineEnvKeyList(
  options: TmuxInlineEnvOptions,
): options is readonly string[] {
  return Array.isArray(options);
}

// Strip env vars that tmux uses to detect it is being invoked from inside an
// existing tmux client. When the backend itself runs inside a tmux session
// (e.g. the remote-SSH backend launched via `tmux new-session -d -s elevenex-backend`),
// child tmux invocations inherit `TMUX`/`TMUX_PANE` and refuse to attach with
// "sessions should be nested with care, unset $TMUX to force". Use this on every
// env passed to a tmux subprocess (new-session, attach, set-environment, …).
export function stripInheritedTmuxEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const { TMUX: _tmux, TMUX_PANE: _tmuxPane, ...rest } = env;
  return rest;
}

// Default interactive shell for a brand-new user terminal. POSIX systems honour
// $SHELL (set by login), then the account's login shell, then a platform fallback.
// Windows has no $SHELL and no /bin/zsh — prefer PowerShell (pwsh if installed, else Windows PowerShell),
// then cmd.exe as a last resort.
export function getDefaultUserShell(): string {
  if (IS_WINDOWS) {
    return (
      process.env.SHELL ||
      findBinary('pwsh') ||
      findBinary('powershell') ||
      process.env.ComSpec ||
      'powershell.exe'
    );
  }
  return getUserShell();
}

/** Fresh terminal/action creation must not consult NSS synchronously during construction. */
export async function getDefaultUserShellAsync(): Promise<string> {
  const explicit = process.env.SHELL?.trim();
  if (explicit) return explicit;
  if (IS_WINDOWS)
    return (
      process.env.SHELL ||
      (await findBinaryAsync('pwsh')) ||
      (await findBinaryAsync('powershell')) ||
      process.env.ComSpec ||
      'powershell.exe'
    );
  const env = await buildAugmentedEnvAsync();
  const shell = env.SHELL?.trim() || accountShell.cached;
  if (!shell)
    throw new Error(
      'Account shell is still preparing. Retry after startup finishes.',
    );
  return shell;
}

// Map a persisted shell to one that can actually run on this platform. User
// terminals store their shell in the database; rows created on macOS/Linux (or
// before Windows support existed) hold POSIX paths like `/bin/zsh` that Windows
// cannot launch. Substitute the platform default for those so existing
// terminals still open.
export function normalizeShellForPlatform(shell: string): string {
  if (!IS_WINDOWS) return shell;
  if (!shell || shell.startsWith('/')) return getDefaultUserShell();
  return shell;
}

// Return the shell flags needed to run `command` as a one-shot child process.
// POSIX shells use `-lc`; PowerShell uses `-Command`; cmd.exe uses `/c`.
export function buildShellCommandArgs(
  shell: string,
  command: string,
): string[] {
  if (!IS_WINDOWS) return ['-lc', command];
  const base = basename(shell)
    .toLowerCase()
    .replace(/\.exe$/, '');
  if (base === 'pwsh' || base === 'powershell') {
    return ['-Command', command];
  }
  // cmd.exe and fallback
  return ['/c', command];
}

// Build a `KEY1='val' KEY2='val' ...` prefix string suitable for inlining in
// the shell command passed to `tmux new-session`. The default mode inlines only
// critical tmux-stale vars; `mode: 'full'` is for generic user commands where
// arbitrary login-shell exports must be visible. Skips unset values and env
// keys that cannot be represented as POSIX shell assignments.
export function buildTmuxInlineEnvPrefix(
  env: NodeJS.ProcessEnv,
  options: TmuxInlineEnvOptions = [],
): string {
  const normalized = isTmuxInlineEnvKeyList(options)
    ? { mode: 'critical' as const, extraKeys: options }
    : { mode: options.mode ?? 'critical', extraKeys: options.extraKeys ?? [] };
  const keys =
    normalized.mode === 'full'
      ? Object.keys(env)
      : [...TMUX_INLINE_ENV_KEYS, ...normalized.extraKeys];
  const parts: string[] = [];
  for (const key of keys) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const value = env[key];
    if (typeof value !== 'string' || value.length === 0) continue;
    parts.push(`${key}=${shSingleQuote(value)}`);
  }
  return parts.join(' ');
}

export function buildAugmentedEnv(
  base: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): NodeJS.ProcessEnv {
  // Merge order: login-shell baseline → caller's env (higher priority) → augmented PATH.
  // This ensures user-defined exports (tokens, tool homes, custom vars) are present
  // even when the backend was started without a login shell (Electron / Finder launch).
  // When `cwd` is provided we use the per-cwd cache so version-manager hooks (nvm,
  // fnm, direnv, …) resolve the project-local version. Without a cwd we fall back
  // to the global cache, which may be empty during early bootstrap — in that case
  // we start a background refresh and still augment PATH from process.env, just
  // without rc-file additions.
  const shellEnv = cwd ? getCwdEnv(cwd) : getCachedShellEnv();
  if (
    !IS_WINDOWS &&
    !cwd &&
    !_shellEnvCache &&
    !shellRefreshes.has(undefined)
  ) {
    void refreshLoginShellEnv();
  }
  return mergeAugmentedEnv(base, cwd, shellEnv);
}

function mergeAugmentedEnv(
  base: NodeJS.ProcessEnv,
  cwd: string | undefined,
  shellEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const pathKey = getPathEnvKey(base);
  // A default/copy of process.env includes our global shell projection. It is
  // not a caller override: worktree exports and unsets must supersede it.
  const merged = shellProjection.compose(shellEnv, base);
  const shellAgent = shellConfiguredSshAgentSocket(merged, shellEnv);
  if (shellAgent !== undefined) merged.SSH_AUTH_SOCK = shellAgent;
  // `base` (the backend's own launch-time env) must not clobber PWD once we've
  // resolved a specific target cwd — otherwise every spawned terminal inherits
  // the backend process's stale PWD instead of the worktree it's opening.
  if (cwd) {
    merged.PWD = cwd;
  }
  // PATH ordering matters because dedup keeps the first occurrence: whichever
  // version-manager bin appears first wins for `node`/`python`/etc lookups.
  //
  // - With a `cwd`: the per-cwd shell env was captured by running zsh inside
  //   that worktree, so its PATH already reflects `.nvmrc`/chpwd hooks. We
  //   put it FIRST so the project-local node beats anything `process.env.PATH`
  //   accumulated from earlier (global) loads — which often includes the
  //   wrong default version on top of the right one.
  //
  // - Without a `cwd`: keep the historical order (base first) so that values
  //   the host explicitly set via systemd/launchd/CLI continue to take
  //   precedence over the rc-file baseline.
  const combinedPath = cwd
    ? buildAugmentedPath(getPathEnvValue(shellEnv), getPathEnvValue(base))
    : buildAugmentedPath(getPathEnvValue(base), getPathEnvValue(shellEnv));
  const env = ensureUtf8Locale(
    withNormalizedPathEnv(merged, combinedPath, pathKey),
  );
  assertSubprocessEnvironment(env);
  return env;
}

async function captureAugmentedEnv(
  base: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  signal?: AbortSignal,
  refreshWorktree = false,
): Promise<NodeJS.ProcessEnv> {
  const hasWorktreeCapture = cwd && _cwdEnvCache.get(cwd)?.captured;
  if (!_shellEnvCache && !hasWorktreeCapture) {
    await refreshLoginShellEnv();
  }
  signal?.throwIfAborted();
  if (shellEnvironmentDisposed)
    throw new Error('Shell environment is shutting down.');

  if (!IS_WINDOWS && cwd) {
    const entry = _cwdEnvCache.get(cwd);
    if (refreshWorktree || !entry?.captured) {
      if (
        !refreshWorktree &&
        entry?.attempted &&
        !shellRefreshes.has(cwd) &&
        Date.now() >= entry.lastRefreshAttemptAt &&
        Date.now() - entry.lastRefreshAttemptAt < REFRESH_THROTTLE_MS
      )
        return mergeAugmentedEnv(base, cwd, entry.env);
      // Use this caller's capture directly. The LRU can evict its entry while
      // it waits, and rereading the cache would return a different fallback
      // (and schedule yet another capture).
      // Warm terminal launches can use the last environment if the queue
      // cannot admit the refresh. Cold launches still need a required read.
      const captured = await refreshCwdEnvAsync(
        cwd,
        Date.now(),
        !entry?.captured,
      );
      signal?.throwIfAborted();
      if (shellEnvironmentDisposed)
        throw new Error('Shell environment is shutting down.');
      return mergeAugmentedEnv(
        base,
        cwd,
        captured ?? entry?.env ?? getCachedShellEnv(),
      );
    }
  }

  if (!cwd || IS_WINDOWS) {
    return mergeAugmentedEnv(base, cwd, getCachedShellEnv());
  }
  return buildAugmentedEnv(base, cwd);
}

/** Callers own a deadline, not the shared capture. Warm reads are immediate unless requested. */
export async function buildAugmentedEnvAsync(
  base: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  options: {
    readonly signal?: AbortSignal;
    readonly refreshWorktree?: boolean;
  } = {},
): Promise<NodeJS.ProcessEnv> {
  if (shellEnvironmentDisposed)
    throw new Error('Shell environment is shutting down.');
  options.signal?.throwIfAborted();
  const cachedWorktree = cwd ? _cwdEnvCache.get(cwd) : undefined;
  const refreshWorktree = Boolean(cwd && options.refreshWorktree);
  if (
    (IS_WINDOWS && (_shellEnvCache || !shellRefreshes.has(undefined))) ||
    (!refreshWorktree && (cwd ? cachedWorktree?.captured : _shellEnvCache))
  )
    return buildAugmentedEnv(base, cwd);
  const waiter = new AbortController();
  const pending = captureAugmentedEnv(base, cwd, waiter.signal, refreshWorktree);
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      waiter.abort();
      finish();
      reject(new Error('Shell environment request cancelled.'));
    };
    const timer = setTimeout(() => {
      waiter.abort();
      finish();
      if (cachedWorktree?.captured && !shellEnvironmentDisposed) {
        try {
          resolve(mergeAugmentedEnv(base, cwd, cachedWorktree.env));
        } catch (error) {
          reject(error);
        }
        return;
      }
      reject(
        new Error(
          'Shell environment is still preparing. Retry after startup finishes.',
        ),
      );
    }, shellOptions.coldWaitMs);
    timer.unref();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    void pending.then(
      (env) => {
        finish();
        resolve(env);
      },
      (error: unknown) => {
        finish();
        reject(
          error instanceof Error
            ? error
            : new Error('Shell environment preparation failed.'),
        );
      },
    );
  });
}

/** Keep backend readiness responsive while a custom slow shell warms in the background. */
export async function warmShellEnvironment(
  pending = refreshLoginShellEnv(true),
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), shellOptions.bootstrapWaitMs);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
