import { EventEmitter } from 'node:events';
import * as pty from 'node-pty';
import { UserPtyManager } from './user-pty-manager.service.js';
import {
  buildAugmentedEnv,
  buildAugmentedEnvAsync,
  findBinary,
  normalizeShellForPlatform,
  stripInheritedTmuxEnv,
} from '../config/system-paths.js';
import { execFileQuiet } from '../terminal/async-process.js';
import { shouldUseTmux } from '../config/backend-runtime-mode.js';
import { WindowsTerminalPath } from './windows-terminal-path.js';

jest.mock('node-pty', () => ({
  spawn: jest.fn(),
}));

jest.mock('../config/system-paths.js', () => ({
  buildAugmentedEnv: jest.fn(),
  buildAugmentedEnvAsync: jest.fn(),
  findBinary: jest.fn(() => null),
  normalizeShellForPlatform: jest.fn((shell: string) => shell),
  stripInheritedTmuxEnv: jest.fn((env: NodeJS.ProcessEnv) => env),
}));

jest.mock('../terminal/async-process.js', () => ({
  execFileQuiet: jest.fn(),
}));

jest.mock('../config/backend-runtime-mode.js', () => ({
  shouldUseTmux: jest.fn(() => true),
}));

type MockPty = EventEmitter & {
  kill: jest.Mock;
  onData: jest.Mock;
  onExit: jest.Mock;
  pid: number;
  resize: jest.Mock;
  write: jest.Mock;
};

const createdPtys: MockPty[] = [];

function createMockPty(): MockPty {
  const process = new EventEmitter() as MockPty;
  process.kill = jest.fn();
  process.onData = jest.fn();
  process.onExit = jest.fn((callback) => {
    process.on('exit', callback);
    return { dispose: () => process.off('exit', callback) };
  });
  process.pid = 123;
  process.resize = jest.fn();
  process.write = jest.fn();
  createdPtys.push(process);
  return process;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe('UserPtyManager', () => {
  const mockSpawn = jest.mocked(pty.spawn);
  const mockBuildAugmentedEnv = jest.mocked(buildAugmentedEnv);
  const mockBuildAugmentedEnvAsync = jest.mocked(buildAugmentedEnvAsync);
  const mockFindBinary = jest.mocked(findBinary);
  const mockNormalizeShellForPlatform = jest.mocked(normalizeShellForPlatform);
  const mockStripInheritedTmuxEnv = jest.mocked(stripInheritedTmuxEnv);
  const mockExecFileQuiet = jest.mocked(execFileQuiet);
  const mockShouldUseTmux = jest.mocked(shouldUseTmux);

  let manager: UserPtyManager;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(WindowsTerminalPath.prototype, 'supplement').mockResolvedValue(undefined);
    mockBuildAugmentedEnv.mockReturnValue({ PATH: '/mock/bin' });
    mockBuildAugmentedEnvAsync.mockResolvedValue({ PATH: '/mock/bin' });
    mockFindBinary.mockReturnValue(null);
    mockNormalizeShellForPlatform.mockImplementation((shell) => shell);
    mockStripInheritedTmuxEnv.mockImplementation((env) => env);
    mockShouldUseTmux.mockReturnValue(true);
    mockExecFileQuiet.mockResolvedValue(undefined);
    mockSpawn.mockReturnValue(createMockPty() as never);
    manager = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);
  });

  afterEach(() => {
    manager.onModuleDestroy();
    for (const process of createdPtys.splice(0))
      process.emit('exit', { exitCode: 0 });
    jest.restoreAllMocks();
  });

  it('does not resolve or invoke tmux when the backend is local', async () => {
    mockShouldUseTmux.mockReturnValue(false);
    mockFindBinary.mockReturnValue('/usr/bin/tmux');
    mockFindBinary.mockClear();
    manager = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);

    await manager.spawn(4, '/repo/worktree', '/bin/zsh');

    expect(mockFindBinary).not.toHaveBeenCalled();
    expect(mockExecFileQuiet).not.toHaveBeenCalled();
    expect(mockSpawn).toHaveBeenCalledWith(
      '/bin/zsh',
      [],
      expect.objectContaining({ cwd: '/repo/worktree' }),
    );
  });

  it('waits for terminal exit before releasing a task environment', async () => {
    mockShouldUseTmux.mockReturnValue(false);
    const process = createMockPty();
    process.onExit.mockImplementation((callback) => {
      process.on('exit', callback);
      return { dispose: () => process.off('exit', callback) };
    });
    mockSpawn.mockReturnValue(process as never);
    manager = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);
    await manager.spawn(3, '/repo/worktree', '/bin/zsh');
    let stopped = false;
    const pending = manager.destroy(3, true).then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(manager.isAlive(3)).toBe(true);
    process.emit('exit', { exitCode: 0 });
    await pending;
    expect(manager.isAlive(3)).toBe(false);
    expect(await manager.spawn(3, '/repo/worktree', '/bin/zsh', 0)).toBeNull();
  });

  it('waits for the project login environment before starting a fresh shell', async () => {
    mockShouldUseTmux.mockReturnValue(false);
    manager = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);
    const env = createDeferred<NodeJS.ProcessEnv>();
    mockBuildAugmentedEnvAsync.mockReturnValue(env.promise);

    const pending = manager.spawn(3, '/repo/worktree', '/bin/zsh');
    await Promise.resolve();

    expect(mockBuildAugmentedEnvAsync).toHaveBeenCalledWith(
      process.env,
      '/repo/worktree',
    );
    expect(mockSpawn).not.toHaveBeenCalled();
    env.resolve({ PATH: '/repo/project/bin', PROJECT_LOGIN_ENV: 'configured' });
    await pending;
    expect(mockSpawn).toHaveBeenCalledWith(
      '/bin/zsh',
      [],
      expect.objectContaining({
        cwd: '/repo/worktree',
        env: {
          PATH: '/repo/project/bin',
          PROJECT_LOGIN_ENV: 'configured',
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        },
      }),
    );
  });

  it('waits for a refreshed worktree environment before opening a desktop shell', async () => {
    const env = createDeferred<NodeJS.ProcessEnv>();
    mockBuildAugmentedEnvAsync.mockReturnValue(env.promise);
    const pending = manager.spawnDesktop(
      3,
      '/repo/worktree',
      '/bin/zsh',
      null,
      0,
      false,
    );
    await Promise.resolve();

    expect(mockBuildAugmentedEnvAsync).toHaveBeenCalledWith(
      process.env,
      '/repo/worktree',
      { refreshWorktree: true },
    );
    expect(mockSpawn).not.toHaveBeenCalled();

    env.resolve({ PATH: '/new-tools/bin:/usr/bin' });
    await pending;
    expect(mockSpawn).toHaveBeenCalledWith(
      '/bin/zsh',
      [],
      expect.objectContaining({
        env: expect.objectContaining({ PATH: '/new-tools/bin:/usr/bin' }),
      }),
    );
  });

  it('refreshes for project scripts and lets custom login shells initialize themselves', async () => {
    const profile = { executable: '/bin/bash', args: [], env: {}, login: true };
    const script = { id: 'check', name: 'check', cmd: 'npm run check', file: 'npm', args: ['run', 'check'] };

    await manager.spawnDesktop(7, '/repo/worktree', '/bin/bash', script, 0, true, { profile });
    await manager.spawnDesktop(8, '/repo/worktree', '/bin/bash', null, 0, true, { profile });

    expect(mockBuildAugmentedEnvAsync).toHaveBeenNthCalledWith(
      1, process.env, '/repo/worktree', { refreshWorktree: true },
    );
    expect(mockBuildAugmentedEnvAsync).toHaveBeenNthCalledWith(
      2, process.env, '/repo/worktree', { refreshWorktree: false },
    );
    expect(mockSpawn).toHaveBeenNthCalledWith(1, 'npm', ['run', 'check'], expect.anything());
    expect(mockSpawn).toHaveBeenNthCalledWith(2, '/bin/bash', ['-l'], expect.anything());
  });

  const itWindows = process.platform === 'win32' ? it : it.skip;
  itWindows('looks up Windows Path only when the profile leaves it inherited', async () => {
    const supplement = jest.mocked(WindowsTerminalPath.prototype.supplement)
      .mockImplementation(async (env) => { env.PATH = 'D:\\NewTools'; });
    mockBuildAugmentedEnvAsync.mockImplementation(async () => ({ PATH: 'C:\\Inherited' }));
    await manager.spawnDesktop(7, 'C:\\repo', 'cmd.exe');
    await manager.spawnDesktop(8, 'C:\\repo', 'cmd.exe', null, 0, true, {
      profile: { executable: 'cmd.exe', args: [], env: { Path: 'C:\\Profile' }, login: false },
    });

    expect(supplement).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenNthCalledWith(1, 'cmd.exe', [], expect.objectContaining({
      env: expect.objectContaining({ PATH: 'D:\\NewTools' }),
    }));
    expect(mockSpawn).toHaveBeenNthCalledWith(2, 'cmd.exe', [], expect.objectContaining({
      env: expect.objectContaining({ Path: 'C:\\Profile' }),
    }));
    expect(mockSpawn.mock.calls[1][2]?.env).not.toHaveProperty('PATH');
  });

  it('reattaches to an existing tmux shell without another login environment probe', async () => {
    mockFindBinary.mockReturnValue('/usr/bin/tmux');
    manager = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);
    await manager.spawn(3, '/repo/worktree', '/bin/zsh');

    expect(mockBuildAugmentedEnvAsync).not.toHaveBeenCalled();
    expect(mockBuildAugmentedEnv).toHaveBeenCalledWith(
      process.env,
      '/repo/worktree',
    );
    expect(mockSpawn).toHaveBeenCalledWith(
      '/usr/bin/tmux',
      ['attach', '-t', 'elevenex-uterm-3'],
      expect.anything(),
    );
    expect(
      mockExecFileQuiet.mock.calls.filter(
        ([, args]) => args[0] === 'has-session',
      ),
    ).toHaveLength(1);
  });

  it('waits for the project login environment when creating a new tmux shell', async () => {
    mockFindBinary.mockReturnValue('/usr/bin/tmux');
    const env = createDeferred<NodeJS.ProcessEnv>();
    mockBuildAugmentedEnvAsync.mockReturnValue(env.promise);
    mockExecFileQuiet.mockImplementation(async (_file, args) => {
      if (args[0] === 'has-session') throw new Error('No session');
    });
    manager = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);
    const pending = manager.spawn(3, '/repo/worktree', '/bin/zsh');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(
      mockExecFileQuiet.mock.calls.some(
        ([, args]) => args[0] === 'new-session',
      ),
    ).toBe(false);

    env.resolve({ PATH: '/repo/project/bin' });
    await pending;
    expect(mockExecFileQuiet).toHaveBeenCalledWith(
      '/usr/bin/tmux',
      expect.arrayContaining(['new-session']),
      expect.objectContaining({
        env: expect.objectContaining({ PATH: '/repo/project/bin' }),
      }),
    );
  });

  it('coalesces concurrent spawns for the same terminal', async () => {
    const firstSpawn = manager.spawn(3, '/repo/worktree', '/bin/zsh');
    const secondSpawn = manager.spawn(3, '/repo/worktree', '/bin/zsh');
    await Promise.all([firstSpawn, secondSpawn]);

    expect(mockBuildAugmentedEnvAsync).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('cancels an in-flight tmux spawn before any terminal PTY starts', async () => {
    mockFindBinary.mockReturnValue('/usr/bin/tmux');
    manager = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);
    const sessionCheck = createDeferred<void>();
    const checkRequested = createDeferred<void>();
    mockExecFileQuiet.mockImplementation((_file, args) => {
      if (args.includes('has-session')) {
        checkRequested.resolve();
        return sessionCheck.promise;
      }
      return Promise.resolve();
    });
    const spawnPromise = manager.spawn(3, '/repo/worktree', '/bin/zsh');
    await checkRequested.promise;

    expect(manager.kill(3)).toBe(true);
    sessionCheck.resolve();
    await expect(spawnPromise).resolves.toBeNull();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(manager.isAlive(3)).toBe(false);
  });

  it('cancels a fresh shell while its project environment is loading', async () => {
    const env = createDeferred<NodeJS.ProcessEnv>();
    mockBuildAugmentedEnvAsync.mockReturnValue(env.promise);
    const pending = manager.spawn(3, '/repo/worktree', '/bin/zsh');
    await Promise.resolve();
    manager.kill(3);
    env.resolve({ PATH: '/repo/project/bin' });

    await expect(pending).resolves.toBeNull();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'notifies the gateway when the current shell exits (tmux=%s)',
    async (useTmux) => {
      mockFindBinary.mockReturnValue(useTmux ? '/usr/bin/tmux' : null);
      const gateway = { sendToTerminal: jest.fn(), onProcessExit: jest.fn() };
      manager = new UserPtyManager(gateway as never);
      const shell = (await manager.spawn(
        3,
        '/repo/worktree',
        '/bin/zsh',
      )) as unknown as MockPty;
      shell.onExit.mock.calls[0][0]({ exitCode: 0, signal: undefined });

      expect(manager.isAlive(3)).toBe(false);
      expect(gateway.onProcessExit).toHaveBeenCalledTimes(1);
      expect(gateway.onProcessExit).toHaveBeenCalledWith(3);
      manager.write(3, 'input after exit');
      expect(shell.write).not.toHaveBeenCalled();
    },
  );

  it('ignores stale exit events from a replaced terminal PTY process', async () => {
    jest.useFakeTimers();
    let nextPid = 200;
    mockSpawn.mockImplementation(() => {
      const process = createMockPty();
      process.pid = nextPid++;
      return process as never;
    });

    try {
      const first = await manager.spawn(3, '/repo/worktree', '/bin/zsh');
      expect(first).not.toBeNull();
      manager.kill(3);
      const second = await manager.spawn(3, '/repo/worktree', '/bin/zsh');
      expect(second).not.toBeNull();

      (first as unknown as MockPty).onExit.mock.calls[0][0]({
        exitCode: 0,
        signal: undefined,
      });

      expect(manager.isAlive(3)).toBe(true);
      const gateway = (
        manager as unknown as { gateway: { onProcessExit: jest.Mock } }
      ).gateway;
      expect(gateway.onProcessExit).not.toHaveBeenCalled();

      (second as unknown as MockPty).onExit.mock.calls[0][0]({
        exitCode: 0,
        signal: undefined,
      });

      expect(manager.isAlive(3)).toBe(false);
      expect(gateway.onProcessExit).toHaveBeenCalledTimes(1);
      expect(gateway.onProcessExit).toHaveBeenCalledWith(3);
      jest.advanceTimersByTime(5000);
    } finally {
      jest.useRealTimers();
    }
  });

  it('serializes tmux resizes so the latest frontend size wins', async () => {
    mockFindBinary.mockReturnValue('/usr/bin/tmux');
    manager = new UserPtyManager({
      sendToTerminal: jest.fn(),
      onProcessExit: jest.fn(),
    } as never);

    const firstResize = createDeferred<void>();
    mockExecFileQuiet.mockImplementation((_file, args) => {
      if (args.includes('100x20')) {
        return firstResize.promise;
      }
      return Promise.resolve();
    });

    const process = createMockPty();
    (
      manager as unknown as {
        processes: Map<
          number,
          {
            pty: MockPty;
            terminalId: number;
            tmuxSessionName: string;
            pid: number;
            useTmux: boolean;
          }
        >;
      }
    ).processes.set(3, {
      pty: process,
      terminalId: 3,
      tmuxSessionName: 'elevenex-uterm-3',
      pid: process.pid,
      useTmux: true,
    });

    manager.resize(3, 100, 20);
    manager.resize(3, 120, 30);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(process.resize).toHaveBeenNthCalledWith(1, 100, 20);
    expect(process.resize).toHaveBeenNthCalledWith(2, 120, 30);
    expect(mockExecFileQuiet).toHaveBeenCalledTimes(2);

    firstResize.resolve();
    await firstResize.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(mockExecFileQuiet.mock.calls.map((call) => call[1])).toEqual([
      ['set-option', '-t', 'elevenex-uterm-3', 'window-size', 'latest'],
      ['set-option', '-t', 'elevenex-uterm-3', 'default-size', '100x20'],
      ['set-option', '-t', 'elevenex-uterm-3', 'window-size', 'latest'],
      ['set-option', '-t', 'elevenex-uterm-3', 'default-size', '120x30'],
    ]);
  });
  it('keeps a direct PTY alive on UI detach and replays output produced while hidden', async () => {
    mockShouldUseTmux.mockReturnValue(false);
    const gateway = { sendToTerminal: jest.fn(), onProcessExit: jest.fn() };
    manager = new UserPtyManager(gateway as never);
    const process = (await manager.spawn(
      3,
      '/repo/worktree',
      '/bin/zsh',
    )) as unknown as MockPty;
    const onData = process.onData.mock.calls[0][0] as (data: string) => void;
    onData('before hiding\r\n');
    manager.detach(3);
    onData('while hidden\r\n');
    manager.replayOutput(3);

    expect(process.kill).not.toHaveBeenCalled();
    expect(manager.isAlive(3)).toBe(true);
    expect(gateway.sendToTerminal).toHaveBeenLastCalledWith(
      3,
      '\x1bcbefore hiding\r\nwhile hidden\r\n',
    );
    manager.write(3, 'echo still-alive\r');
    expect(process.write).toHaveBeenCalledWith('echo still-alive\r');
  });

  it('allows a local terminal to finish starting after the UI detaches', async () => {
    mockShouldUseTmux.mockReturnValue(false);
    const gateway = { sendToTerminal: jest.fn(), onProcessExit: jest.fn() };
    manager = new UserPtyManager(gateway as never);
    const spawn = manager.spawn(3, '/repo/worktree', '/bin/zsh');
    manager.detach(3);

    await expect(spawn).resolves.not.toBeNull();
    expect(manager.isAlive(3)).toBe(true);
  });

  it('kills retained local PTYs and discards replay output on backend shutdown', async () => {
    jest.useFakeTimers();
    try {
      mockShouldUseTmux.mockReturnValue(false);
      const gateway = { sendToTerminal: jest.fn(), onProcessExit: jest.fn() };
      manager = new UserPtyManager(gateway as never);
      const process = (await manager.spawn(
        3,
        '/repo/worktree',
        '/bin/zsh',
      )) as unknown as MockPty;
      process.onData.mock.calls[0][0]('retained output');
      manager.detach(3);
      manager.onApplicationShutdown();
      gateway.sendToTerminal.mockClear();
      manager.replayOutput(3);

      expect(process.kill).toHaveBeenCalledTimes(1);
      expect(manager.isAlive(3)).toBe(false);
      expect(gateway.sendToTerminal).not.toHaveBeenCalled();
      await expect(
        manager.spawn(3, '/repo/worktree', '/bin/zsh'),
      ).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels pending local spawns when the backend shuts down', async () => {
    mockShouldUseTmux.mockReturnValue(false);
    const gateway = { sendToTerminal: jest.fn(), onProcessExit: jest.fn() };
    manager = new UserPtyManager(gateway as never);
    const spawn = manager.spawn(3, '/repo/worktree', '/bin/zsh');
    manager.onModuleDestroy();

    await expect(spawn).resolves.toBeNull();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('still detaches remote tmux attachments when the UI disconnects', async () => {
    jest.useFakeTimers();
    try {
      mockFindBinary.mockReturnValue('/usr/bin/tmux');
      manager = new UserPtyManager({
        sendToTerminal: jest.fn(),
        onProcessExit: jest.fn(),
      } as never);
      const process = (await manager.spawn(
        3,
        '/repo/worktree',
        '/bin/zsh',
      )) as unknown as MockPty;
      manager.detach(3);

      expect(process.kill).toHaveBeenCalledTimes(1);
      expect(manager.isAlive(3)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
  it('terminates the retired PTY without killing its replacement', async () => {
    jest.useFakeTimers();
    try {
      const first = createMockPty();
      const second = createMockPty();
      mockSpawn
        .mockReturnValueOnce(first as never)
        .mockReturnValueOnce(second as never);
      await manager.spawn(3, '/repo/worktree', '/bin/zsh');
      manager.kill(3);
      expect(manager.isAlive(3)).toBe(false);
      await manager.spawn(3, '/repo/worktree', '/bin/zsh');
      jest.advanceTimersByTime(5000);
      expect(first.kill.mock.calls).toEqual(process.platform === 'win32' ? [[]] : [['SIGHUP'], ['SIGKILL']]);
      expect(second.kill).not.toHaveBeenCalled();
      first.emit('exit', { exitCode: 137 });
      expect(manager.isAlive(3)).toBe(true);
      expect((manager as any).gateway.onProcessExit).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels escalation on exit and waits for all retired PTYs during strict shutdown', async () => {
    jest.useFakeTimers();
    try {
      const first = createMockPty();
      const second = createMockPty();
      mockSpawn
        .mockReturnValueOnce(first as never)
        .mockReturnValueOnce(second as never);
      await manager.spawn(3, '/repo/worktree', '/bin/zsh');
      manager.kill(3);
      await manager.spawn(3, '/repo/worktree', '/bin/zsh');
      manager.kill(3);
      let stopped = false;
      const pending = manager.destroy(3, true).then(() => {
        stopped = true;
      });
      first.emit('exit', { exitCode: 0 });
      await Promise.resolve();
      expect(stopped).toBe(false);
      jest.advanceTimersByTime(5000);
      const windows = process.platform === 'win32';
      expect(first.kill.mock.calls).toEqual(windows ? [[]] : [['SIGHUP']]);
      expect(second.kill.mock.calls).toEqual(windows ? [[]] : [['SIGHUP'], ['SIGKILL']]);
      second.emit('exit', { exitCode: 137 });
      await pending;
      expect(stopped).toBe(true);
      expect((manager as any).pendingKills.size).toBe(0);
      expect((manager as any).gateway.onProcessExit).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
