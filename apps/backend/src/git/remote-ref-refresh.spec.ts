import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyFetchFailure,
  killLiveFetchGroups,
  describeSavedRef,
  RemoteRefRefresher,
  RemoteRefRefreshError,
  runFetchProcess,
  type FetchProcessOptions,
} from './remote-ref-refresh';

const node = process.execPath;
const posix = process.platform !== 'win32';

function script(source: string, options: Partial<FetchProcessOptions> = {}) {
  return runFetchProcess(node, ['-e', source], {
    cwd: process.cwd(),
    ...options,
  });
}

async function failure(
  promise: Promise<unknown>,
): Promise<RemoteRefRefreshError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RemoteRefRefreshError) return error;
    throw error;
  }
  throw new Error('Expected the fetch to fail.');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('runFetchProcess', () => {
  it('keeps a slow fetch alive while it reports progress', async () => {
    // 600ms total, far beyond the 250ms idle timeout, with output every 80ms.
    const result = await script(
      `let n = 0; const t = setInterval(() => { process.stderr.write('Receiving objects: ' + (n += 10) + '% (1/10)\\r'); if (n >= 70) { clearInterval(t); } }, 80);`,
      { idleTimeoutMs: 250, hardTimeoutMs: 10_000 },
    );
    expect(result.durationMs).toBeGreaterThanOrEqual(500);
  });

  it('stops a fetch that makes no progress and names the last progress', async () => {
    const error = await failure(
      script(
        `process.stderr.write('Receiving objects:  43% (43/100)\\r'); setTimeout(() => {}, 30000);`,
        { idleTimeoutMs: 300, killGraceMs: 200 },
      ),
    );
    expect(error.reason).toBe('idle_timeout');
    expect(error.message).toBe(
      'git fetch made no progress for 0s (last: Receiving objects:  43% (43/100)).',
    );
    // Windows taskkill may report an exit code or a forced termination instead of SIGTERM.
    if (posix) expect(error.detail.signal).toBe('SIGTERM');
    else expect(error.detail.signal ?? error.detail.exitCode).not.toBeNull();
    expect(error.detail.durationMs).toBeLessThan(5_000);
  });

  it('enforces the hard cap even while progress continues', async () => {
    const error = await failure(
      script(
        `setInterval(() => process.stderr.write('Resolving deltas: 1% (1/100)\\r'), 30);`,
        {
          idleTimeoutMs: 300,
          hardTimeoutMs: 700,
          killGraceMs: 200,
        },
      ),
    );
    expect(error.reason).toBe('hard_timeout');
    expect(error.message).toMatch(/^git fetch did not finish within 1s/);
    expect(error.detail.durationMs).toBeGreaterThanOrEqual(650);
    expect(error.detail.durationMs).toBeLessThan(5_000);
  });

  (posix ? it : it.skip)(
    'terminates the whole process group, including helpers such as ssh',
    async () => {
      const file = join(
        tmpdir(),
        `elevenex-fetch-helper-${process.pid}-${Date.now()}`,
      );
      const error = await failure(
        script(
          `const { spawn } = require('node:child_process');
           const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
           require('node:fs').writeFileSync(${JSON.stringify(file)}, String(child.pid));
           setInterval(() => {}, 1000);`,
          { idleTimeoutMs: 400, killGraceMs: 200 },
        ),
      );
      expect(error.reason).toBe('idle_timeout');
      const helper = Number(await readFile(file, 'utf8'));
      await rm(file, { force: true });
      expect(helper).toBeGreaterThan(0);
      // The orphaned helper is reaped by init shortly after the group signal.
      const end = Date.now() + 3_000;
      while (alive(helper) && Date.now() < end)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(alive(helper)).toBe(false);
    },
  );

  (posix ? it : it.skip)(
    'settles and kills a helper that ignores SIGTERM and holds stderr after git exits',
    async () => {
      const file = join(
        tmpdir(),
        `elevenex-fetch-stuck-${process.pid}-${Date.now()}`,
      );
      const started = Date.now();
      const error = await failure(
        script(
          `const { spawn } = require('node:child_process');
           // Inherits stderr, ignores SIGTERM and outlives git.
           const helper = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'inherit'] });
           require('node:fs').writeFileSync(${JSON.stringify(file)}, String(helper.pid));
           process.stderr.write('Receiving objects: 10% (1/10)\\r');
           setInterval(() => {}, 1000);`,
          { idleTimeoutMs: 300, killGraceMs: 400 },
        ),
      );
      const elapsed = Date.now() - started;
      expect(error.reason).toBe('idle_timeout');
      // Idle timeout + at most the stdio wait or grace, plus scheduling slack.
      expect(elapsed).toBeLessThan(300 + 1_000 + 400 + 1_000);
      const helper = Number(await readFile(file, 'utf8'));
      await rm(file, { force: true });
      const end = Date.now() + 3_000;
      while (alive(helper) && Date.now() < end)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(alive(helper)).toBe(false);
    },
  );

  (posix ? it : it.skip)(
    'escalates to SIGKILL after the grace period',
    async () => {
      const error = await failure(
        script(
          `process.on('SIGTERM', () => {}); process.stderr.write('Counting objects: 1\\n'); setInterval(() => {}, 1000);`,
          { idleTimeoutMs: 300, killGraceMs: 300 },
        ),
      );
      expect(error.reason).toBe('idle_timeout');
      expect(error.detail.signal).toBe('SIGKILL');
    },
  );

  it('stops when the caller cancels', async () => {
    const controller = new AbortController();
    const pending = script(
      `setInterval(() => process.stderr.write('Receiving objects: 1%\\r'), 50);`,
      {
        signal: controller.signal,
        killGraceMs: 200,
      },
    );
    setTimeout(() => controller.abort(), 150);
    const error = await failure(pending);
    expect(error.reason).toBe('cancelled');
  });

  it('reports exit code and bounded, progress-free stderr', async () => {
    const error = await failure(
      script(
        `process.stderr.write('remote: Enumerating objects: 5, done.\\nReceiving objects: 100% (5/5)\\r\\nfatal: couldn\\'t find remote ref refs/heads/nope\\n'); process.exit(128);`,
        { target: 'origin/nope' },
      ),
    );
    expect(error.reason).toBe('missing_ref');
    expect(error.message).toBe(
      "origin/nope does not exist on the remote. fatal: couldn't find remote ref refs/heads/nope",
    );
    expect(error.detail).toMatchObject({
      exitCode: 128,
      signal: null,
      stderr: "fatal: couldn't find remote ref refs/heads/nope",
      lastProgress: 'Receiving objects: 100% (5/5)',
    });
  });
});

describe('killLiveFetchGroups', () => {
  (posix ? it : it.skip)(
    'sends the pending SIGKILL at once, as the exit hook does on shutdown',
    async () => {
      const file = join(
        tmpdir(),
        `elevenex-fetch-exit-${process.pid}-${Date.now()}`,
      );
      const controller = new AbortController();
      // The helper reports its PID only once it ignores SIGTERM.
      const helperSource = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000);`;
      const pending = script(
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helperSource)}], { stdio: 'ignore' });
         process.stderr.write('Counting objects: 1\\n');
         setInterval(() => {}, 1000);`,
        // The grace period outlasts the test: only the hook can stop the helper.
        { signal: controller.signal, killGraceMs: 60_000 },
      );
      for (let n = 0; n < 200; n++) {
        if (await readFile(file, 'utf8').catch(() => '')) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort();
      await expect(pending).rejects.toMatchObject({ reason: 'cancelled' });
      const helper = Number(await readFile(file, 'utf8'));
      await rm(file, { force: true });
      expect(alive(helper)).toBe(true);
      killLiveFetchGroups();
      const end = Date.now() + 3_000;
      while (alive(helper) && Date.now() < end)
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(alive(helper)).toBe(false);
    },
  );
});

describe('classifyFetchFailure', () => {
  const classify = (
    stderr: string,
    exitCode: number | null = 128,
    signal: string | null = null,
  ) =>
    classifyFetchFailure({ stderr, exitCode, signal, target: 'origin/main' });

  it.each([
    [
      'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
      'auth',
    ],
    [
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      'auth',
    ],
    [
      'ERROR: Repository not found.\nfatal: Could not read from remote repository.',
      'auth',
    ],
    [
      'ssh: Could not resolve hostname github.com: Name or service not known',
      'network',
    ],
    [
      "fatal: unable to access 'https://x/': Failed to connect to x port 443: Connection refused",
      'network',
    ],
    [
      'fetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF',
      'network',
    ],
    ["fatal: couldn't find remote ref refs/heads/gone", 'missing_ref'],
    [
      "error: cannot lock ref 'refs/remotes/origin/main': Unable to create '/r/.git/refs/remotes/origin/main.lock': File exists.",
      'locked',
    ],
    ['fatal: something unexpected', 'other'],
  ])('classifies %s as %s', (stderr, reason) => {
    expect(classify(stderr).reason).toBe(reason);
  });

  it('redacts credentials embedded in remote URLs', () => {
    expect(
      classify(
        "fatal: unable to access 'https://user:ghp_secret@github.com/o/r.git/': Could not resolve host: github.com",
      ).message,
    ).toBe(
      "Could not reach the remote for origin/main. fatal: unable to access 'https://***@github.com/o/r.git/': Could not resolve host: github.com",
    );
  });

  it('falls back to the exit code or signal without stderr', () => {
    expect(classify('', 1).message).toBe('git fetch exited with code 1.');
    expect(classify('', null, 'SIGKILL').message).toBe(
      'git fetch was terminated by SIGKILL.',
    );
  });

  it('prefers the termination cause over stderr', () => {
    expect(
      classifyFetchFailure({
        stderr: 'fatal: early EOF',
        exitCode: null,
        signal: 'SIGTERM',
        terminatedFor: 'idle_timeout',
        idleTimeoutMs: 75_000,
      }).message,
    ).toBe('git fetch made no progress for 75s.');
    expect(
      classifyFetchFailure({
        stderr: '',
        exitCode: null,
        signal: 'SIGTERM',
        terminatedFor: 'hard_timeout',
        hardTimeoutMs: 15 * 60_000,
      }).message,
    ).toBe('git fetch did not finish within 15 min.');
  });
});

describe('RemoteRefRefresher', () => {
  const target = {
    remote: 'origin',
    branch: 'main',
    ref: 'refs/remotes/origin/main',
  };
  let runs: {
    args: readonly string[];
    options: FetchProcessOptions;
    settle: (error?: Error) => void;
  }[];
  let refresher: RemoteRefRefresher;
  const afterFetch = jest.fn();

  beforeEach(() => {
    runs = [];
    afterFetch.mockReset();
    refresher = new RemoteRefRefresher({
      repositoryKey: () => Promise.resolve('/repo/.git'),
      afterFetch,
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
    });
  });

  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it('never starts a fetch if the caller leaves during key discovery', async () => {
    const controller = new AbortController();
    const first = refresher.refresh('/repo', target, { signal: controller.signal });
    controller.abort();
    const detached = refresher.refresh('/repo', target);
    refresher.abortAll();
    await expect(detached).rejects.toMatchObject({ reason: 'cancelled' });
    await expect(first).rejects.toMatchObject({ reason: 'cancelled' });
    await expect(refresher.refresh('/repo', target, { signal: controller.signal }))
      .rejects.toMatchObject({ reason: 'cancelled' });
    await tick();
    expect(runs).toHaveLength(0);
    expect(afterFetch).not.toHaveBeenCalled();
  });

  it('keeps cooldowns for recent refs without retaining unlimited history', async () => {
    const many = new RemoteRefRefresher({
      repositoryKey: async () => 'repo',
      run: async () => ({ durationMs: 1 }),
      afterFetch: () => undefined,
    });
    const ref = (id: number) => ({ ...target, ref: 'refs/remotes/origin/feature-' + id });
    for (let id = 0; id < 5000; id++) await many.refresh('/repo', ref(id));
    expect(await many.prewarmWaitMs('/repo', ref(0))).toBe(0);
    expect(await many.prewarmWaitMs('/repo', ref(4999))).toBeGreaterThan(0);
  });

  it('coalesces concurrent refreshes of one ref across worktrees', async () => {
    const first = refresher.refresh('/repo', target);
    const second = refresher.refresh('/repo-worktree', target, {
      signal: new AbortController().signal,
    });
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
    await Promise.all([first, second]);
    expect(afterFetch).toHaveBeenCalledTimes(1);
    // Freshly refreshed: background prewarms wait before fetching again.
    expect(await refresher.prewarmWaitMs('/repo', target)).toBeGreaterThan(0);
    // A finished fetch is not reused: the next caller fetches again.
    void refresher.refresh('/repo', target);
    await tick();
    expect(runs).toHaveLength(2);
    runs[1].settle();
  });

  it('stops the fetch only after every waiting caller cancels', async () => {
    const a = new AbortController();
    const b = new AbortController();
    const first = refresher.refresh('/repo', target, { signal: a.signal });
    const second = refresher.refresh('/repo', target, { signal: b.signal });
    await tick();
    a.abort();
    await expect(first).rejects.toMatchObject({ reason: 'cancelled' });
    expect(runs[0].options.signal?.aborted).toBe(false);
    b.abort();
    await expect(second).rejects.toMatchObject({ reason: 'cancelled' });
    expect(runs[0].options.signal?.aborted).toBe(true);
  });

  it('keeps a fetch running for callers that wait without a signal', async () => {
    const a = new AbortController();
    const waiting = refresher.refresh('/repo', target, { signal: a.signal });
    const detached = refresher.refresh('/repo', target);
    await tick();
    a.abort();
    await expect(waiting).rejects.toMatchObject({ reason: 'cancelled' });
    expect(runs[0].options.signal?.aborted).toBe(false);
    runs[0].settle();
    await detached;
  });

  it('shares failures with every waiting caller', async () => {
    const first = refresher.refresh('/repo', target);
    const second = refresher.refresh('/repo', target, {
      signal: new AbortController().signal,
    });
    await tick();
    runs[0].settle(
      new RemoteRefRefreshError('network', 'Could not reach the remote.', {
        exitCode: 128,
        signal: null,
        stderr: 'fatal: early EOF',
        lastProgress: null,
        durationMs: 1,
      }),
    );
    await expect(first).rejects.toMatchObject({ reason: 'network' });
    await expect(second).rejects.toMatchObject({ reason: 'network' });
    expect(afterFetch).not.toHaveBeenCalled();
  });
});

describe('RemoteRefRefresher lifecycle', () => {
  const target = {
    remote: 'origin',
    branch: 'main',
    ref: 'refs/remotes/origin/main',
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const cancelledError = () =>
    new RemoteRefRefreshError('cancelled', 'cancelled', {
      exitCode: null,
      signal: 'SIGTERM',
      stderr: '',
      lastProgress: null,
      durationMs: 1,
    });

  (posix ? it : it.skip)(
    'removes a fetch whose helper held stderr open, so the next setup starts fresh',
    async () => {
      let runs = 0;
      const refresher = new RemoteRefRefresher({
        repositoryKey: () => Promise.resolve('/repo/.git'),
        afterFetch: () => undefined,
        idleTimeoutMs: 300,
        killGraceMs: 300,
        run: (_command, _args, options) => {
          runs++;
          return runFetchProcess(
            node,
            [
              '-e',
              `require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000)"], { stdio: ['ignore', 'ignore', 'inherit'] });
               setInterval(() => {}, 1000);`,
            ],
            { ...options, cwd: process.cwd(), env: process.env },
          );
        },
      });
      await expect(refresher.refresh('/repo', target)).rejects.toMatchObject({
        reason: 'idle_timeout',
      });
      const next = refresher.refresh('/repo', target, {
        signal: AbortSignal.timeout(5_000),
      });
      await tick();
      expect(runs).toBe(2);
      await expect(next).rejects.toMatchObject({ reason: 'idle_timeout' });
    },
  );

  it('retires a cancelled fetch at once and starts the next one after it exits', async () => {
    const runs: {
      signal: AbortSignal | undefined;
      settle: (error?: Error) => void;
    }[] = [];
    const refresher = new RemoteRefRefresher({
      repositoryKey: () => Promise.resolve('/repo/.git'),
      afterFetch: () => undefined,
      // Exiting after an abort takes a while, as git cleanup does.
      run: (_command, _args, options) =>
        new Promise((resolve, reject) => {
          runs.push({
            signal: options.signal,
            settle: (error) =>
              error ? reject(error) : resolve({ durationMs: 1 }),
          });
        }),
    });
    const first = new AbortController();
    const cancelled = refresher.refresh('/repo', target, {
      signal: first.signal,
    });
    await tick();
    first.abort();
    await expect(cancelled).rejects.toMatchObject({ reason: 'cancelled' });
    expect(runs[0].signal?.aborted).toBe(true);
    // A new caller does not join the cancelled fetch...
    const fresh = refresher.refresh('/repo', target, {
      signal: new AbortController().signal,
    });
    await tick();
    // ...and does not race it for the ref lock while it is still exiting.
    expect(runs).toHaveLength(1);
    runs[0].settle(cancelledError());
    await tick();
    await tick();
    expect(runs).toHaveLength(2);
    expect(runs[1].signal?.aborted).toBe(false);
    runs[1].settle();
    await expect(fresh).resolves.toBeUndefined();
  });

  it('backs off background prewarms after failures and resets after success', async () => {
    const runs: ((error?: Error) => void)[] = [];
    const refresher = new RemoteRefRefresher({
      repositoryKey: () => Promise.resolve('/repo/.git'),
      afterFetch: () => undefined,
      run: () =>
        new Promise((resolve, reject) => {
          runs.push((error) =>
            error ? reject(error) : resolve({ durationMs: 1 }),
          );
        }),
    });
    const failure = () =>
      new RemoteRefRefreshError('network', 'Could not reach the remote.', {
        exitCode: 128,
        signal: null,
        stderr: '',
        lastProgress: null,
        durationMs: 1,
      });
    const minutes = async () =>
      Math.round((await refresher.prewarmWaitMs('/repo', target)) / 60_000);
    expect(await minutes()).toBe(0);
    const attempt = async (error?: Error) => {
      const pending = refresher.refresh('/repo', target).catch(() => undefined);
      await tick();
      // A running attempt also defers prewarms.
      expect(await minutes()).toBeGreaterThan(0);
      runs[runs.length - 1](error);
      await pending;
    };
    await attempt(failure());
    expect(await minutes()).toBe(2);
    await attempt(failure());
    expect(await minutes()).toBe(4);
    await attempt(failure());
    expect(await minutes()).toBe(8);
    await attempt();
    expect(await minutes()).toBe(2);
  });
});

describe('describeSavedRef', () => {
  const now = Date.parse('2026-12-10T16:00:00Z');
  it('prefers the local fetch time and falls back to the commit date', () => {
    const commit = 'a'.repeat(40);
    expect(
      describeSavedRef(
        {
          commit,
          fetchedAt: '2026-12-09T21:00:00Z',
          committedAt: '2026-12-01T00:00:00Z',
        },
        now,
      ),
    ).toBe('aaaaaaa, last fetched 19 hours ago');
    expect(
      describeSavedRef(
        { commit, fetchedAt: null, committedAt: '2026-12-07T16:00:00Z' },
        now,
      ),
    ).toBe('aaaaaaa, committed 3 days ago');
    expect(
      describeSavedRef({ commit, fetchedAt: null, committedAt: null }, now),
    ).toBe('aaaaaaa, age unknown');
  });
});
