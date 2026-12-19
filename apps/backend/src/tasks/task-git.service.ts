import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  type OnModuleDestroy,
} from '@nestjs/common';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { worktreeSimpleGit } from '../config/system-paths.js';
import { copyCacheString } from '../git/git-cache.js';
import { getElevenexDataRoot } from '../config/app-data-paths.js';
import { BoundedLogFile } from '../backend-logs/bounded-log-file.js';
import {
  describeSavedRef,
  gitRepositoryKey,
  RemoteRefRefreshError,
  remoteRefRefresher,
  savedRefInfo,
  type RemoteRefRefresher,
  type SavedRefInfo,
} from '../git/remote-ref-refresh.js';

export interface WorktreeStatus {
  dirty: boolean;
  conflicts: boolean;
  branch: string | null;
  head: string;
}

export function taskBranchSlug(name: string): string {
  return (
    name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 100)
      .replace(/-+$/g, '') || 'task'
  );
}

export function taskRemoteRef(
  ref: string,
  remotes: readonly string[],
): { remote: string; branch: string; ref: string } | null {
  if (ref.startsWith('refs/heads/')) return null;
  const value = ref.replace(/^refs\/remotes\//, '');
  let remote: string | undefined;
  for (const name of remotes) {
    if (value.startsWith(`${name}/`) && (!remote || name.length > remote.length))
      remote = name;
  }
  return remote
    ? {
        remote,
        branch: value.slice(remote.length + 1),
        ref: `refs/remotes/${value}`,
      }
    : null;
}

@Injectable()
export class TaskGitService implements OnModuleDestroy {
  private readonly logger = new Logger(TaskGitService.name);
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Background prewarms stop with the backend; task waits stop with their task. */
  private readonly lifetime = new AbortController();
  /** Shared with change review so one ref is never fetched twice at once. */
  protected readonly refresher: RemoteRefRefresher = remoteRefRefresher;
  /**
   * Refresh failures, readable after the fact even when backend stdio is
   * discarded. The stored task error holds the same summary for the UI.
   */
  protected readonly refreshLog = new BoundedLogFile(() =>
    path.join(getElevenexDataRoot(), 'logs', 'git-refresh.log'),
  );

  async repositoryKey(repoPath: string): Promise<string> {
    return gitRepositoryKey(repoPath);
  }

  async exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(operation);
    this.queues.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.queues.get(key) === pending) this.queues.delete(key);
    }
  }

  async validateBranch(repoPath: string, branch: string): Promise<void> {
    if (!branch.trim() || branch.startsWith('-') || branch.startsWith('@{')) {
      throw new BadRequestException('Enter a valid branch name.');
    }
    try {
      await worktreeSimpleGit(repoPath).raw([
        'check-ref-format',
        '--branch',
        branch,
      ]);
    } catch {
      throw new BadRequestException(`“${branch}” is not a valid branch name.`);
    }
  }

  async resolve(repoPath: string, ref: string): Promise<string> {
    try {
      return (
        await worktreeSimpleGit(repoPath).raw([
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${ref}^{commit}`,
        ])
      ).trim();
    } catch {
      throw new BadRequestException(
        `Could not find “${ref}”. Choose another branch or revision.`,
      );
    }
  }

  async hasLocalBranch(repoPath: string, branch: string): Promise<boolean> {
    try {
      await this.resolve(repoPath, `refs/heads/${branch}`);
      return true;
    } catch {
      return false;
    }
  }

  async remoteRef(
    repoPath: string,
    ref: string,
  ): Promise<{ remote: string; branch: string; ref: string } | null> {
    if (ref.startsWith('refs/heads/')) return null;
    const remotes = await worktreeSimpleGit(repoPath).getRemotes();
    return taskRemoteRef(
      ref,
      remotes.map(({ name }) => name),
    );
  }

  /**
   * Refreshes a remote-tracking base before task setup. With `useSavedRef`
   * the fetch is skipped and the saved revision, with its age, is returned so
   * callers can surface that the base may be stale.
   */
  async refresh(
    repoPath: string,
    ref: string,
    useSavedRef = false,
    signal?: AbortSignal,
  ): Promise<SavedRefInfo | null> {
    const target = await this.remoteRef(repoPath, ref);
    if (!target) return null;
    if (useSavedRef) {
      const saved = await savedRefInfo(repoPath, target.ref);
      if (!saved) throw new ConflictException('No saved revision is available. Refresh the base and retry.');
      this.logger.log(
        `Using saved ${target.ref} (${describeSavedRef(saved)}) in ${repoPath} without refreshing it.`,
      );
      return saved;
    }
    try {
      await this.refresher.refresh(repoPath, target, {
        signal,
        repositoryKey: await this.repositoryKey(repoPath),
      });
      return null;
    } catch (error) {
      const failure =
        error instanceof RemoteRefRefreshError
          ? error
          : new RemoteRefRefreshError(
              'other',
              error instanceof Error ? error.message : String(error),
              {
                exitCode: null,
                signal: null,
                stderr: '',
                lastProgress: null,
                durationMs: 0,
              },
            );
      const saved = await savedRefInfo(repoPath, target.ref);
      const savedText = saved
        ? ` The saved revision is ${describeSavedRef(saved)}.`
        : '';
      const log = `Could not refresh ${target.ref} in ${repoPath} (${failure.reason}, exit ${failure.detail.exitCode ?? '-'}, signal ${failure.detail.signal ?? '-'}, ${Math.round(failure.detail.durationMs / 1000)}s): ${failure.message}${savedText}${failure.detail.stderr ? `\n${failure.detail.stderr}` : ''}`;
      if (failure.reason === 'cancelled') this.logger.log(log);
      else {
        this.logger.warn(log);
        void this.refreshLog.append(log);
      }
      throw new ConflictException({
        code: 'fetch_failed',
        message: `Could not refresh ${ref}: ${failure.message}${savedText}`,
        ref,
        reason: failure.reason,
        failure: failure.message,
        detail: failure.detail,
        savedCommit: saved?.commit ?? null,
        savedCommittedAt: saved?.committedAt ?? null,
        savedFetchedAt: saved?.fetchedAt ?? null,
      });
    }
  }

  /**
   * Starts a background refresh of the base a coming task setup will use, so
   * that setup joins the running fetch or finds the ref current. Callers pass
   * the same ref their setup resolves. Attempts are spaced out per ref, with
   * backoff after failures. Never throws; the promise only aids tests.
   */
  prewarm(repoPath: string, ref: string | null): Promise<void> {
    return (async () => {
      if (!ref) return;
      const target = await this.remoteRef(repoPath, ref);
      if (!target) return;
      const repositoryKey = await this.repositoryKey(repoPath);
      const wait = await this.refresher.prewarmWaitMs(
        repoPath,
        target,
        repositoryKey,
      );
      if (wait > 0) return;
      await this.refresher.refresh(repoPath, target, {
        signal: this.lifetime.signal,
        repositoryKey,
      });
    })().catch((error: unknown) => {
      if (
        error instanceof RemoteRefRefreshError &&
        error.reason === 'cancelled'
      )
        return;
      const message = `Background refresh of ${ref} in ${repoPath} failed${
        error instanceof RemoteRefRefreshError ? ` (${error.reason})` : ''
      }: ${error instanceof Error ? error.message : String(error)}`;
      this.logger.debug(message);
      // Prewarms start only when the per-ref backoff allows, which also
      // bounds how often this is written.
      void this.refreshLog.append(message);
    });
  }

  onModuleDestroy(): void {
    this.lifetime.abort();
    // Fetches run in their own process groups; do not leave them behind.
    this.refresher.abortAll();
  }

  async defaultBase(repoPath: string): Promise<string | null> {
    return (await this.branchDefaults(repoPath)).baseRef;
  }

  async branchDefaults(
    repoPath: string,
  ): Promise<{ baseRef: string | null; remotes: readonly string[] }> {
    const git = worktreeSimpleGit(repoPath);
    // Only inspect candidate defaults, without reading every branch's subject
    // or launching a rev-parse process for each missing candidate.
    const [configuredRemotes, output] = await Promise.all([
      git.getRemotes(),
      git.raw([
        'for-each-ref',
        '--format=%(refname)%00%(symref)%00%(objecttype)',
        'refs/remotes/*/HEAD',
        'refs/remotes/*/main',
        'refs/remotes/*/master',
        'refs/heads/main',
        'refs/heads/master',
      ]),
    ]);
    const candidates = new Map(
      output.split('\n').flatMap((line) => {
        const [ref, target, type] = line.split('\0');
        return type === 'commit' ? [[ref, target] as const] : [];
      }),
    );
    const remotes = configuredRemotes.sort((a, b) =>
      a.name === 'origin'
        ? -1
        : b.name === 'origin'
          ? 1
          : a.name.localeCompare(b.name),
    );
    const remoteNames = remotes.map(({ name }) => name);
    for (const name of remoteNames) {
      const target = candidates.get(`refs/remotes/${name}/HEAD`);
      if (target) return { baseRef: target, remotes: remoteNames };
      for (const branch of ['main', 'master']) {
        const ref = `refs/remotes/${name}/${branch}`;
        if (candidates.has(ref)) return { baseRef: ref, remotes: remoteNames };
      }
    }
    const local = ['refs/heads/main', 'refs/heads/master'].find((ref) =>
      candidates.has(ref),
    );
    return { baseRef: local ?? null, remotes: remoteNames };
  }

  /** A clean index can still belong to a paused rebase, bisect, or sequencer. */
  async hasOperationInProgress(worktreePath: string): Promise<boolean> {
    const gitDir = (
      await worktreeSimpleGit(worktreePath).raw([
        'rev-parse',
        '--absolute-git-dir',
      ])
    ).trim();
    const markers = [
      'rebase-merge',
      'rebase-apply',
      'sequencer',
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'BISECT_LOG',
    ];
    const present = await Promise.all(
      markers.map(async (marker) => {
        try {
          await fs.stat(path.join(gitDir, marker));
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') return false;
          throw error;
        }
      }),
    );
    return present.some(Boolean);
  }

  /** Count the tracked paths a checkout from one commit to another rewrites.
   * Tree comparison reads no blobs, so it stays cheap even in large monorepos.
   */
  async changedPathCount(
    repoPath: string,
    from: string,
    to: string,
  ): Promise<number> {
    if (from === to) return 0;
    try {
      const output = await worktreeSimpleGit(repoPath).raw([
        'diff-tree',
        '-r',
        '-z',
        '--name-only',
        '--no-renames',
        from,
        to,
      ]);
      return output.split('\0').filter(Boolean).length;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  /**
   * `persistIndex` is only for idle checkouts no task or process is using.
   * The backend disables optional index locks so its reads never race a
   * foreground write, but then Git cannot save refreshed stat data or the
   * untracked cache, and every status rescans the whole tree (seconds in
   * large repositories). Persisting once keeps later lock-free reads fast.
   */
  async status(
    worktreePath: string,
    options: { persistIndex?: boolean } = {},
  ): Promise<WorktreeStatus> {
    const git = worktreeSimpleGit(worktreePath);
    if (options.persistIndex) git.env('GIT_OPTIONAL_LOCKS', '1');
    const output = await git.raw([
      'status',
      '--porcelain=v2',
      '--branch',
      '--no-ahead-behind',
      // Task ownership needs dirty/conflict flags, not rename identities.
      '--no-renames',
      '-z',
      '--untracked-files=normal',
    ]);
    let branch: string | null = null;
    let head: string | undefined;
    let offset = 0;
    // Headers precede file records. Read only those small fields instead of
    // allocating one string per changed path in a very dirty repository.
    while (output.startsWith('# ', offset)) {
      const end = output.indexOf('\0', offset);
      if (end === -1) throw new Error('Incomplete task status headers.');
      const record = output.slice(offset, end);
      if (record.startsWith('# branch.head ')) {
        const value = record.slice('# branch.head '.length);
        branch = value === '(detached)' ? null : copyCacheString(value);
      } else if (record.startsWith('# branch.oid ')) {
        head = copyCacheString(record.slice('# branch.oid '.length));
      }
      offset = end + 1;
    }
    if (!head || !/^[a-f0-9]{40,64}$/.test(head))
      throw new BadRequestException(
        'Could not find “HEAD”. Choose another branch or revision.',
      );
    const firstRecord = output.slice(offset, offset + 2);
    // With --no-renames every pathname stays inside its prefixed record, so
    // looking for a NUL-delimited unmerged prefix cannot match filename text.
    if (offset < output.length && !/^[1u?] $/.test(firstRecord))
      throw new Error('Unknown task status record.');
    return {
      dirty: offset < output.length,
      conflicts: firstRecord === 'u ' || output.includes('\0u ', offset),
      branch,
      head,
    };
  }
}
