import { execFile, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { stopOpenCodeProcess } from './opencode-process.js';

jest.mock('node:child_process', () => ({ execFile: jest.fn() }));

describe('OpenCode process cleanup', () => {
  it('closes owned descendants of a Windows launcher and leaves an exited process alone', () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 12701,
      exitCode: null as number | null,
      signalCode: null,
      kill: jest.fn(),
    });
    const processHandle = child as unknown as ChildProcess;
    stopOpenCodeProcess(processHandle);
    if (process.platform === 'win32') {
      expect(execFile).toHaveBeenCalledWith(
        join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'taskkill.exe',
        ),
        ['/PID', '12701', '/T', '/F'],
        { timeout: 5000, windowsHide: true },
        expect.any(Function),
      );
      expect(child.kill).not.toHaveBeenCalled();
    } else {
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    }
    child.exitCode = 0;
    child.emit('exit', 0);
    jest.clearAllMocks();
    stopOpenCodeProcess(processHandle);
    expect(execFile).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });
});
