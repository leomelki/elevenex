import { execFile, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

/** Windows npm/batch launchers own a shell with the native server beneath
 * it. Terminating just the shell leaves the listener and its work running. */
export function stopOpenCodeProcess(child: ChildProcess): void {
  const running = () => child.exitCode == null && child.signalCode == null;
  if (!running()) return;
  if (process.platform === 'win32' && child.pid) {
    const taskkill = join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'taskkill.exe',
    );
    execFile(
      taskkill,
      ['/PID', String(child.pid), '/T', '/F'],
      { timeout: 5000, windowsHide: true },
      (error) => {
        if (error && running()) child.kill();
      },
    );
    return;
  }
  child.kill('SIGTERM');
  const force = setTimeout(() => {
    if (running()) child.kill('SIGKILL');
  }, 3000);
  force.unref();
  child.once('exit', () => clearTimeout(force));
}
