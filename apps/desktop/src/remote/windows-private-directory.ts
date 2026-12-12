import { execFile } from 'node:child_process';
import { join } from 'node:path';

/**
 * Win32-OpenSSH rejects a config or key file that any account other than the
 * user, SYSTEM or Administrators can access ("Bad owner or permissions").
 * `chmod` does not change Windows ACLs, and a profile's Temp folder can grant
 * other accounts access that every new file inherits: for example sandboxes
 * such as the Codex Windows sandbox add their own users there. Give the app's
 * private SSH directory an explicit ACL instead of inheriting one.
 */
export async function restrictToCurrentUser(directory: string, signal: AbortSignal, run: Run = runSystemTool): Promise<void> {
  const user = await currentUserSid(signal, run);
  // (OI)(CI) makes files the app writes here inherit exactly these entries.
  await run('icacls.exe', [directory, '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], signal);
}

export type Run = (tool: string, args: readonly string[], signal: AbortSignal) => Promise<string>;

/** The SID from `whoami /user`; the account name alone can be ambiguous across domains. */
export async function currentUserSid(signal: AbortSignal, run: Run = runSystemTool): Promise<string> {
  const output = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh'], signal);
  const sid = /"(S-1-5-[0-9-]+)"\s*$/m.exec(output)?.[1];
  if (!sid) throw new Error('The Windows account SID is unavailable');
  return sid;
}

function runSystemTool(tool: string, args: readonly string[], signal: AbortSignal): Promise<string> {
  // An absolute System32 path: never a same-named program from PATH or the working directory.
  const path = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', tool);
  return new Promise((resolve, reject) => {
    execFile(path, [...args], { signal, windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}
