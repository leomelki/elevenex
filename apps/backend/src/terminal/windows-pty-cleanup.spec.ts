import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

(process.platform === 'win32' ? it : it.skip)('releases the Windows PTY worker and pipe after a short command exits naturally', async () => {
  const script = [
    "const pty = require('node-pty').spawn(process.execPath, ['-e', 'console.log(42)'], { env: process.env });",
    "pty.onData(() => {});",
    "const { disposeExitedConpty } = require(process.argv[1]);",
    "pty.onExit(event => { disposeExitedConpty(pty); console.log('exit=' + event.exitCode); });",
  ].join('\n');
  const helper = join(__dirname, '../../dist/terminal/windows-pty-cleanup.js');
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', script, helper], {
    cwd: join(__dirname, '../..'), windowsHide: true, timeout: 10000, maxBuffer: 4096,
  });
  expect(stdout).toContain('exit=0');
}, 15000);

