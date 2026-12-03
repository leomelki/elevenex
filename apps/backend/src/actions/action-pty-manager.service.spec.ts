import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as pty from 'node-pty';
import { ActionPtyManager } from './action-pty-manager.service.js';
import {
  buildAugmentedEnvAsync,
  findBinary,
  getDefaultUserShellAsync,
} from '../config/system-paths.js';
import { execFileAsync, execFileQuiet } from '../terminal/async-process.js';
import { shouldUseTmux } from '../config/backend-runtime-mode.js';

jest.mock('node-pty', () => ({
  spawn: jest.fn(),
}));

jest.mock('../config/system-paths.js', () => ({
  buildAugmentedEnvAsync: jest.fn(),
  findBinary: jest.fn(),
  getDefaultUserShellAsync: jest.fn().mockResolvedValue('/bin/sh'),
}));

jest.mock('../terminal/async-process.js', () => ({
  execFileQuiet: jest.fn(),
  execFileAsync: jest.fn(),
}));

jest.mock('../config/backend-runtime-mode.js', () => ({
  shouldUseTmux: jest.fn(() => true),
}));

type MockPty = EventEmitter & {
  kill: jest.Mock;
  onData: jest.Mock;
  onExit: jest.Mock;
  pid: number;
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

describe('ActionPtyManager', () => {
  const mockSpawn = jest.mocked(pty.spawn);
  const mockExecFileQuiet = jest.mocked(execFileQuiet);
  const mockBuildAugmentedEnv = jest.mocked(buildAugmentedEnvAsync);
  const mockFindBinary = jest.mocked(findBinary);
  const mockGetDefaultUserShell = jest.mocked(getDefaultUserShellAsync);
  const mockShouldUseTmux = jest.mocked(shouldUseTmux);

  let tmpDir: string;
  let manager: ActionPtyManager | null;

  beforeEach(() => {
    jest.resetAllMocks();
    manager = null;
    jest
      .spyOn(ActionPtyManager.prototype as any, 'waitForFile')
      .mockResolvedValue(true);
    jest.mocked(execFileAsync).mockImplementation(async (_file, args) => ({
      stdout: args[0] === 'display-message' ? '123\t1' : '',
      stderr: '',
    }));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elevenex-action-test-'));
    jest
      .spyOn(ActionPtyManager.prototype as any, 'getLogFilePath')
      .mockImplementation((id: unknown) => path.join(tmpDir, `${id}.log`));
    jest
      .spyOn(ActionPtyManager.prototype as any, 'getExitCodePath')
      .mockImplementation((id: unknown) => path.join(tmpDir, `${id}.exitcode`));
    mockBuildAugmentedEnv.mockResolvedValue({
      PATH: '/repo/bin:/usr/bin',
      SHELL: '/custom/zsh',
      PWD: '/backend/root',
      ELEVENEX_ACTION_TOKEN: 'abc 123',
      ELEVENEX_ACTION_QUOTED: "it's ok",
      'ELEVENEX-INVALID-KEY': 'ignored',
    });
    mockGetDefaultUserShell.mockResolvedValue('/bin/sh');
    mockShouldUseTmux.mockReturnValue(true);
    mockExecFileQuiet.mockResolvedValue(undefined);
    mockSpawn.mockReturnValue(createMockPty() as never);
  });

  afterEach(() => {
    manager?.onModuleDestroy();
    for (const process of createdPtys.splice(0))
      process.emit('exit', { exitCode: 0 });
    jest.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setup(tmux = false) {
    mockFindBinary.mockReturnValue(tmux ? '/usr/bin/tmux' : null);
    manager = new ActionPtyManager();
    // Keep all test artifacts scoped to this test, including completion markers.
    jest
      .spyOn(manager as any, 'getLogFilePath')
      .mockReturnValue(path.join(tmpDir, 'action.log'));
    jest
      .spyOn(manager as any, 'getExitCodePath')
      .mockReturnValue(path.join(tmpDir, 'action.exitcode'));
    const persistence = {
      flushCurrentOutput: jest.fn().mockResolvedValue(undefined),
      finalizeRun: jest.fn().mockResolvedValue(undefined),
    };
    manager.registerPersistence(persistence);
    return {
      persistence,
      action: { id: 91, worktreePath: tmpDir, command: 'side-effect' },
    };
  }

  it('reattaches tmux actions with the original worktree env and cwd', async () => {
    mockFindBinary.mockReturnValue('/usr/bin/tmux');
    manager = new ActionPtyManager();

    await expect(manager.reattach(42, tmpDir)).resolves.toBe(true);

    expect(mockBuildAugmentedEnv).toHaveBeenCalledWith(process.env, tmpDir);
    expect(mockSpawn).toHaveBeenCalledWith(
      'tail',
      ['-c', '+1', '-F', path.join(tmpDir, '42.log')],
      {
        name: 'xterm-256color',
        cols: 120,
        rows: 32,
        cwd: tmpDir,
        env: expect.objectContaining({
          PATH: '/repo/bin:/usr/bin',
          PWD: tmpDir,
          SHELL: '/custom/zsh',
        }),
      },
    );
  });

  it('coalesces completion snapshots and ignores an old poll after an action reruns', async () => {
    const { action, persistence } = setup(true);
    const first = createMockPty();
    first.kill.mockImplementation(() => first.emit('exit', { exitCode: 0 }));
    const second = createMockPty();
    mockSpawn
      .mockReturnValueOnce(first as never)
      .mockReturnValueOnce(second as never);
    await manager!.reattach(action.id, action.worktreePath);
    jest.mocked(execFileAsync).mockClear();
    const check = createDeferred<{ stdout: string; stderr: string }>();
    jest
      .mocked(execFileAsync)
      .mockImplementation((_file, args) =>
        args[0] === 'display-message'
          ? Promise.resolve({ stdout: '123\t1', stderr: '' })
          : check.promise,
      );
    const poll = (manager as any).pollCompletions();
    await (manager as any).pollCompletions();
    expect(execFileAsync).toHaveBeenCalledTimes(1);
    await manager!.stop(action.id);
    await manager!.reattach(action.id, action.worktreePath);
    check.resolve({ stdout: '', stderr: '' });
    await poll;
    expect(second.kill).not.toHaveBeenCalled();
    expect(persistence.finalizeRun).toHaveBeenCalledTimes(1);
    expect(manager!.isRunning(action.id)).toBe(true);
  });

  it('uses one pane snapshot for multiple actions and leaves them running on a poll error', async () => {
    const { action } = setup(true);
    mockSpawn.mockImplementation(() => createMockPty() as never);
    await manager!.reattach(action.id, action.worktreePath);
    await manager!.reattach(92, action.worktreePath);
    jest.mocked(execFileAsync).mockClear();
    jest
      .mocked(execFileAsync)
      .mockRejectedValueOnce(new Error('permission denied'));
    await (manager as any).pollCompletions();
    expect(execFileAsync).toHaveBeenCalledTimes(1);
    expect(manager!.isRunning(91)).toBe(true);
    expect(manager!.isRunning(92)).toBe(true);
  });

  it('drains the log before its bounded final snapshot and ignores late tail output', async () => {
    const { action, persistence } = setup(true);
    const process = createMockPty();
    process.kill.mockImplementation(() =>
      process.emit('exit', { exitCode: 0 }),
    );
    mockSpawn.mockReturnValue(process as never);
    await manager!.reattach(action.id, action.worktreePath);
    const drained = createDeferred<void>();
    jest
      .spyOn(manager as any, 'waitForLogDrain')
      .mockReturnValue(drained.promise);
    const stop = manager!.stop(action.id, true);
    await new Promise((resolve) => setImmediate(resolve));
    fs.writeFileSync(path.join(tmpDir, 'action.log.1'), 'old');
    fs.writeFileSync(path.join(tmpDir, 'action.log'), ' final');
    drained.resolve();
    await stop;
    process.onData.mock.calls[0][0]('stale tail');
    expect(persistence.finalizeRun.mock.calls[0][1].lastOutput).toBe(
      'old final',
    );
    expect(persistence.finalizeRun).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });
  it('completes a vanished tmux server but does not mistake connection permission errors for exit', async () => {
    const { action, persistence } = setup(true);
    const process = createMockPty();
    process.kill.mockImplementation(() =>
      process.emit('exit', { exitCode: 0 }),
    );
    mockSpawn.mockReturnValue(process as never);
    await manager!.reattach(action.id, action.worktreePath);
    jest.mocked(execFileAsync).mockRejectedValueOnce(
      Object.assign(new Error('missing'), {
        stderr: 'no server running on /tmp/test',
      }),
    );
    const current = (manager as any).processes.get(action.id);
    await (manager as any).pollCompletions();
    await current.completion;
    expect(persistence.finalizeRun).toHaveBeenCalledTimes(1);
    expect(manager!.isRunning(action.id)).toBe(false);
  });

  it('escalates the captured tmux process group while retaining the pane for output drain', async () => {
    jest.useFakeTimers();
    const signal = jest.spyOn(process, 'kill').mockReturnValue(true);
    try {
      const { action } = setup(true);
      const started = Date.now();
      jest.mocked(execFileAsync).mockImplementation(async (_file, args) => ({
        stdout:
          args[0] === 'display-message'
            ? `23456\t${Date.now() - started >= 1600 ? 1 : 0}`
            : 'elevenex-action-91\t0',
        stderr: '',
      }));
      await manager!.reattach(action.id, action.worktreePath);
      mockExecFileQuiet.mockClear();
      const pane = (manager as any).processes.get(action.id);
      const pending = (manager as any).terminateTmuxPane(pane);
      await jest.advanceTimersByTimeAsync(1600);
      await pending;
      expect(signal.mock.calls).toEqual([
        [process.platform === 'win32' ? 23456 : -23456, 'SIGTERM'],
        [process.platform === 'win32' ? 23456 : -23456, 'SIGKILL'],
      ]);
      expect(manager!.isRunning(action.id)).toBe(true);
      expect(
        mockExecFileQuiet.mock.calls.some(
          ([, args]) => args[0] === 'kill-session',
        ),
      ).toBe(false);
    } finally {
      signal.mockRestore();
      jest.useRealTimers();
    }
  });

  it('refuses to escalate when the pane process changes during stop', async () => {
    jest.useFakeTimers();
    const signal = jest.spyOn(process, 'kill').mockReturnValue(true);
    try {
      const { action } = setup(true);
      await manager!.reattach(action.id, action.worktreePath);
      jest
        .mocked(execFileAsync)
        .mockResolvedValueOnce({ stdout: '23456\t0', stderr: '' })
        .mockResolvedValueOnce({ stdout: '23457\t0', stderr: '' });
      const pane = (manager as any).processes.get(action.id);
      const rejected = expect(
        (manager as any).terminateTmuxPane(pane),
      ).rejects.toThrow('pane changed');
      await jest.advanceTimersByTimeAsync(50);
      await rejected;
      expect(signal.mock.calls).toEqual([
        [process.platform === 'win32' ? 23456 : -23456, 'SIGTERM'],
      ]);
      expect(manager!.isRunning(action.id)).toBe(true);
    } finally {
      signal.mockRestore();
      jest.useRealTimers();
    }
  });
  it('keeps a surviving tmux pipe intact on reattach instead of toggling it off', async () => {
    setup(true);
    jest
      .mocked(execFileAsync)
      .mockResolvedValue({ stdout: '1\t0', stderr: '' });
    expect(await manager!.reattach(91, tmpDir)).toBe(true);
    expect(
      mockExecFileQuiet.mock.calls.some(([, args]) => args[0] === 'pipe-pane'),
    ).toBe(false);
  });
  it('resumes reattached output from the captured snapshot end', async () => {
    setup(true);
    const log = path.join(tmpDir, 'action.log');
    fs.writeFileSync(log, 'before');
    mockSpawn.mockImplementation((_file, args) => {
      fs.appendFileSync(log, ' during attach');
      expect(args).toEqual(['-c', '+7', '-F', log]);
      return createMockPty() as never;
    });
    expect(await manager!.reattach(91, tmpDir)).toBe(true);
    expect(manager!.getCurrentOutput(91)).toBe('before');
  });
});
