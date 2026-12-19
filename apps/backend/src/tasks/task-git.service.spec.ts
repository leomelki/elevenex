import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from '@nestjs/common';
import { TaskGitService } from './task-git.service';
import {
  RemoteRefRefresher,
  RemoteRefRefreshError,
  savedRefInfo,
  type FetchProcessOptions,
} from '../git/remote-ref-refresh';
import { worktreeSimpleGit } from '../config/system-paths';
import * as systemPaths from '../config/system-paths';

jest.mock('../git/remote-ref-refresh', () => {
  const actual = jest.requireActual<typeof import('../git/remote-ref-refresh')>(
    '../git/remote-ref-refresh',
  );
  return { ...actual, savedRefInfo: jest.fn() };
});

describe('TaskGitService remote refresh', () => {
  let service: TaskGitService;
  let runs: {
    args: readonly string[];
    options: FetchProcessOptions;
    settle: (error?: Error) => void;
  }[];
  const saved = jest.mocked(savedRefInfo);
  const logAppend = jest.fn<Promise<void>, [string]>();
  const savedRevision = {
    commit: 'a'.repeat(40),
    committedAt: '2026-12-09T20:00:00.000Z',
    fetchedAt: new Date(Date.now() - 19 * 3_600_000).toISOString(),
  };
  beforeEach(() => {
    jest.clearAllMocks();
    runs = [];
    service = new TaskGitService();
    Object.defineProperty(service, 'refresher', {
      value: new RemoteRefRefresher({
        repositoryKey: () => Promise.resolve('/repo/.git'),
        afterFetch: () => undefined,
        run: (_command, args, options) =>
          new Promise((resolve, reject) => {
            const run = {
              args,
              options,
              settle: (error?: Error) =>
                error ? reject(error) : resolve({ durationMs: 1 }),
            };
            runs.push(run);
            options.signal?.addEventListener('abort', () =>
              run.settle(
                new RemoteRefRefreshError('cancelled', 'cancelled', {
                  exitCode: null,
                  signal: 'SIGTERM',
                  stderr: '',
                  lastProgress: null,
                  durationMs: 1,
                }),
              ),
            );
          }),
      }),
    });
    jest.spyOn(service, 'remoteRef').mockResolvedValue({
      remote: 'origin',
      branch: 'main',
      ref: 'refs/remotes/origin/main',
    });
    jest.spyOn(service, 'repositoryKey').mockResolvedValue('/repo/.git');
    Object.defineProperty(service, 'refreshLog', {
      value: { append: logAppend },
    });
    logAppend.mockReset().mockResolvedValue(undefined);
    saved.mockResolvedValue(savedRevision);
  });
  afterEach(() => service.onModuleDestroy());

  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it('coalesces progress-reporting fetches across checkouts', async () => {
    const first = service.refresh('/repo', 'origin/main');
    const second = service.refresh('/other-checkout', 'origin/main');
    await tick();
    expect(runs).toHaveLength(1);
    expect(runs[0].args).toEqual([
      'fetch',
      '--no-tags',
      '--progress',
      'origin',
      '+refs/heads/main:refs/remotes/origin/main',
    ]);
    expect(runs[0].options.env).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
    });
    runs[0].settle();
    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
    void service.refresh('/repo', 'origin/main');
    await tick();
    expect(runs).toHaveLength(2);
    runs[1].settle();
  });

  it('reports the real failure with the saved revision and its age, and logs it', async () => {
    const warn = jest
      .spyOn((service as unknown as { logger: Logger }).logger, 'warn')
      .mockImplementation(() => undefined);
    const refresh = service.refresh('/repo', 'origin/main');
    await tick();
    runs[0].settle(
      new RemoteRefRefreshError(
        'idle_timeout',
        'git fetch made no progress for 90s (last: Receiving objects:  43% (43/100)).',
        {
          exitCode: null,
          signal: 'SIGTERM',
          stderr: '',
          lastProgress: 'Receiving objects:  43% (43/100)',
          durationMs: 120_000,
        },
      ),
    );
    await expect(refresh).rejects.toMatchObject({
      response: {
        code: 'fetch_failed',
        reason: 'idle_timeout',
        failure:
          'git fetch made no progress for 90s (last: Receiving objects:  43% (43/100)).',
        message:
          'Could not refresh origin/main: git fetch made no progress for 90s (last: Receiving objects:  43% (43/100)). The saved revision is aaaaaaa, last fetched 19 hours ago.',
        detail: expect.objectContaining({
          signal: 'SIGTERM',
          durationMs: 120_000,
        }) as unknown,
        savedCommit: savedRevision.commit,
        savedFetchedAt: savedRevision.fetchedAt,
        savedCommittedAt: savedRevision.committedAt,
      },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Could not refresh refs/remotes/origin/main in /repo (idle_timeout',
      ),
    );
    // Also persisted where a discarded stdout cannot lose it.
    expect(logAppend).toHaveBeenCalledWith(warn.mock.calls[0][0]);
  });

  it('skips the fetch for an explicit saved revision and returns its age', async () => {
    await expect(
      service.refresh('/repo', 'origin/main', true),
    ).resolves.toEqual(savedRevision);
    expect(runs).toHaveLength(0);
  });

  it('refuses to resolve a missing saved base from a later ref update', async () => {
    saved.mockResolvedValueOnce(null);
    await expect(service.refresh('/repo', 'origin/main', true)).rejects.toThrow('No saved revision');
    expect(runs).toHaveLength(0);
  });

  it('stops waiting, and stops the fetch, when the only caller cancels', async () => {
    const controller = new AbortController();
    const refresh = service.refresh(
      '/repo',
      'origin/main',
      false,
      controller.signal,
    );
    await tick();
    controller.abort();
    await expect(refresh).rejects.toMatchObject({
      response: { code: 'fetch_failed', reason: 'cancelled' },
    });
    expect(runs[0].options.signal?.aborted).toBe(true);
  });

  it('prewarms a base once, lets setup join it, and does not retry a failing remote on every trigger', async () => {
    const base = 'refs/remotes/origin/main';
    const first = service.prewarm('/repo', base);
    await tick();
    await tick();
    expect(runs).toHaveLength(1);
    // Repeated triggers and a setup while it runs share the one fetch.
    await service.prewarm('/repo', base);
    const setup = service.refresh('/repo', base);
    await tick();
    expect(runs).toHaveLength(1);
    runs[0].settle(
      new RemoteRefRefreshError('network', 'Could not reach the remote.', {
        exitCode: 128,
        signal: null,
        stderr: 'fatal: early EOF',
        lastProgress: null,
        durationMs: 1,
      }),
    );
    await first;
    await expect(setup).rejects.toMatchObject({
      response: { reason: 'network' },
    });
    // The failure backs off later prewarms; explicit setups still fetch.
    for (let index = 0; index < 5; index++)
      await service.prewarm('/repo', base);
    expect(runs).toHaveLength(1);
    // The background failure is persisted once, for the attempt that ran.
    const background = logAppend.mock.calls.filter(([line]) =>
      line.startsWith('Background refresh of refs/remotes/origin/main'),
    );
    expect(background).toEqual([
      [
        'Background refresh of refs/remotes/origin/main in /repo failed (network): Could not reach the remote.',
      ],
    ]);
    void service.refresh('/repo', base).catch(() => undefined);
    await tick();
    expect(runs).toHaveLength(2);
    runs[1].settle();
  });

  it('skips prewarming without a remote-tracking base', async () => {
    await service.prewarm('/repo', null);
    jest.spyOn(service, 'remoteRef').mockResolvedValue(null);
    await service.prewarm('/repo', 'refs/heads/main');
    expect(runs).toHaveLength(0);
  });
});

describe('TaskGitService checkout inspection with real Git', () => {
  let root: string;
  let service: TaskGitService;
  const optionalLocks = process.env.GIT_OPTIONAL_LOCKS;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'elevenex-task-git-')));
    service = new TaskGitService();
    const git = worktreeSimpleGit(root);
    await git.raw(['init']);
    await git.raw(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    await git.addConfig('user.name', 'Task tests');
    await git.addConfig('user.email', 'tasks@example.test');
    await git.addConfig('core.untrackedCache', 'true');
    // Machine-wide signing must not make test commits wait on an agent.
    await git.addConfig('commit.gpgsign', 'false');
    await mkdir(join(root, 'nested', 'deeper'), { recursive: true });
    await writeFile(join(root, 'nested', 'deeper', 'file.txt'), 'one\n');
    await writeFile(join(root, 'top.txt'), 'one\n');
    await git.add('.');
    await git.commit('Initial');
    // Match the backend process, which disables optional index locks.
    process.env.GIT_OPTIONAL_LOCKS = '0';
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (optionalLocks === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = optionalLocks;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('uses one canonical repository key for root, nested, linked and symlinked checkouts', async () => {
    const linked = join(root, 'linked');
    const alias = join(root, 'alias');
    const nested = join(root, 'nested', 'deeper');
    const linkedNested = join(linked, 'nested', 'deeper');
    const nestedAlias = join(root, 'nested-alias');
    await worktreeSimpleGit(root).raw([
      'worktree',
      'add',
      '--detach',
      linked,
      'HEAD',
    ]);
    const aliasType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(linked, alias, aliasType);
    await symlink(nested, nestedAlias, aliasType);
    const key = await realpath(join(root, '.git'));
    for (const checkout of [root, nested, nestedAlias, linked, linkedNested, alias]) {
      expect(await service.repositoryKey(checkout)).toBe(key);
    }
  });

  it('preserves a separate Git directory containing Unicode and significant whitespace', async () => {
    const directory = join(
      root,
      process.platform === 'win32' ? 'git metadata café' : 'git metadata café ',
    );
    await worktreeSimpleGit(root).raw([
      'init',
      '--separate-git-dir',
      directory,
    ]);
    expect(await service.repositoryKey(root)).toBe(await realpath(directory));
  });

  it('saves index caches only when asked to persist them', async () => {
    const index = join(root, '.git', 'index');
    const initial = await readFile(index);
    // Require a tracked stat-cache refresh even if commit already populated
    // the untracked cache. A clean status need not otherwise rewrite the index.
    const timestamp = new Date('2000-01-01T00:00:00Z');
    await utimes(join(root, 'top.txt'), timestamp, timestamp);
    expect(await service.status(root)).toMatchObject({
      dirty: false,
      branch: 'main',
    });
    expect((await readFile(index)).equals(initial)).toBe(true);
    expect(await service.status(root, { persistIndex: true })).toMatchObject({
      dirty: false,
      branch: 'main',
    });
    expect((await readFile(index)).equals(initial)).toBe(false);
    expect(process.env.GIT_OPTIONAL_LOCKS).toBe('0');
  });

  it('reads branch, commit and status in one process without upstream history traversal', async () => {
    const git = worktreeSimpleGit(root);
    const head = await service.resolve(root, 'HEAD');
    const raw = jest.spyOn(git, 'raw');
    jest.spyOn(systemPaths, 'worktreeSimpleGit').mockReturnValue(git);
    expect(await service.status(root)).toEqual({
      branch: 'main',
      head,
      dirty: false,
      conflicts: false,
    });
    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls[0][0]).toContain('--no-ahead-behind');
    expect(raw.mock.calls[0][0]).toContain('--no-renames');
  });

  // This scenario runs many Git subprocesses, whose startup time varies on Windows runners.
  it('handles detached HEAD, renames with header-like paths, untracked files and conflicts', async () => {
    const git = worktreeSimpleGit(root);
    const unusualPath =
      process.platform === 'win32'
        ? '# branch.head misleading name'
        : '# branch.head misleading\nname';
    await git.raw(['mv', 'top.txt', unusualPath]);
    expect(await service.status(root)).toMatchObject({
      branch: 'main',
      dirty: true,
      conflicts: false,
    });
    await git.raw(['reset', '--hard', 'HEAD']);
    await writeFile(join(root, '# branch.head false-branch'), 'local');
    await writeFile(join(root, 'u false-conflict'), 'local');
    await git.add('.');
    await git.raw(['commit', '-m', 'Unusual paths']);
    await git.raw(['mv', '# branch.head false-branch', 'renamed.txt']);
    await git.raw(['mv', 'u false-conflict', 'other-renamed.txt']);
    expect(await service.status(root)).toMatchObject({
      branch: 'main',
      dirty: true,
      conflicts: false,
    });
    await git.raw(['reset', '--hard', 'HEAD']);
    await git.raw(['checkout', '--detach']);
    expect(await service.status(root)).toMatchObject({
      branch: null,
      dirty: false,
      conflicts: false,
    });
    await writeFile(
      join(
        root,
        process.platform === 'win32' ? 'untracked file' : 'untracked\nfile',
      ),
      'local',
    );
    expect(await service.status(root)).toMatchObject({
      branch: null,
      dirty: true,
      conflicts: false,
    });
    await git.raw(['checkout', '-b', 'incoming']);
    await writeFile(join(root, 'top.txt'), 'incoming\n');
    await git.raw(['commit', '-am', 'Incoming']);
    await git.raw(['checkout', 'main']);
    await writeFile(join(root, 'top.txt'), 'current\n');
    await git.raw(['commit', '-am', 'Current']);
    await git.raw(['merge', 'incoming']).catch(() => undefined);
    expect(await service.status(root)).toMatchObject({
      branch: 'main',
      dirty: true,
      conflicts: true,
    });
  }, process.platform === 'win32' ? 20_000 : 5_000);

  it('selects configured remote defaults in two processes, including symbolic custom defaults', async () => {
    const git = worktreeSimpleGit(root);
    await git.raw(['remote', 'add', 'upstream', root]);
    await git.raw(['remote', 'add', 'origin', root]);
    await git.raw(['update-ref', 'refs/remotes/upstream/main', 'HEAD']);
    await git.raw(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    await git.raw(['update-ref', 'refs/remotes/origin/trunk', 'HEAD']);
    await git.raw([
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/trunk',
    ]);
    const raw = jest.spyOn(git, 'raw');
    const remotes = jest.spyOn(git, 'getRemotes');
    jest.spyOn(systemPaths, 'worktreeSimpleGit').mockReturnValue(git);
    expect(await service.defaultBase(root)).toBe('refs/remotes/origin/trunk');
    expect(raw).toHaveBeenCalledTimes(1);
    expect(remotes).toHaveBeenCalledTimes(1);
    await git.raw(['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD']);
    expect(await service.defaultBase(root)).toBe('refs/remotes/origin/main');
    await git.raw(['remote', 'remove', 'origin']);
    expect(await service.defaultBase(root)).toBe('refs/remotes/upstream/main');
    await git.raw(['remote', 'remove', 'upstream']);
    expect(await service.defaultBase(root)).toBe('refs/heads/main');
    await git.raw(['branch', '-m', 'main', 'master']);
    expect(await service.defaultBase(root)).toBe('refs/heads/master');
    await git.raw(['branch', '-m', 'master', 'feature']);
    expect(await service.defaultBase(root)).toBeNull();
  });

  it('counts the tracked paths a checkout between revisions rewrites', async () => {
    const git = worktreeSimpleGit(root);
    const first = await service.resolve(root, 'HEAD');
    await writeFile(join(root, 'top.txt'), 'two\n');
    await writeFile(join(root, 'nested', 'added.txt'), 'new\n');
    await git.add('.');
    await git.commit('Second');
    const second = await service.resolve(root, 'HEAD');
    expect(await service.changedPathCount(root, first, first)).toBe(0);
    expect(await service.changedPathCount(root, first, second)).toBe(2);
    expect(await service.changedPathCount(root, 'missing', second)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});
