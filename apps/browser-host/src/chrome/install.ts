import { spawn, execFile } from 'node:child_process';
import { dirname, join, sep } from 'node:path';
import { createRequire } from 'node:module';
import { access } from 'node:fs/promises';

/** Where a Chromium of ours is, whether it is installed or not. */
export function managedBrowserExecutable(folder: string, configured: string): string {
  const parts = configured.split(sep);
  const index = parts.findIndex(part => /^chromium-[0-9]+$/.test(part));
  if (index < 0) throw new Error('Browser distribution is not supported on this host');
  return join(folder, ...parts.slice(index));
}

export function playwrightInstaller(): string {
  return join(dirname(createRequire(__filename).resolve('patchright-core/package.json')), 'cli.js');
}

/** Supervise the approved runtime's installer, including its downloader child processes. */
export async function installBrowser(
  directory: string,
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const cli = playwrightInstaller();
  await access(cli);
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [cli, 'install', 'chromium', '--no-shell'],
      {
        cwd: directory,
        env: { ...process.env, ...environment, PLAYWRIGHT_BROWSERS_PATH: directory },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let stopped = false,
      bytes = 0;
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (!child.pid) return;
      if (process.platform === 'win32')
        execFile(
          'taskkill',
          ['/pid', String(child.pid), '/T', '/F'],
          { timeout: 5000, windowsHide: true },
          () => undefined,
        );
      else {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          /* Already exited. */
        }
        force = setTimeout(() => {
          if (child.pid && child.exitCode === null && child.signalCode === null)
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              /* Already exited. */
            }
        }, 5000);
      }
    };
    const timer = setTimeout(stop, 180000);
    signal.addEventListener('abort', stop, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(force);
      signal.removeEventListener('abort', stop);
    };
    child.stderr?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 65536) stop();
    });
    child.once('error', () => {
      cleanup();
      reject(new Error('Browser installation could not start'));
    });
    child.once('exit', (code) => {
      cleanup();
      if (code === 0 && !stopped) resolve();
      else reject(new Error('Browser installation failed. Check the host connection and system requirements.'));
    });
  });
}
