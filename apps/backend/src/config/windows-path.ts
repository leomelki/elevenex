import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const READ_REGISTERED_PATH = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  "ConvertTo-Json -Compress -InputObject @([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'))",
].join('\n');

export async function readRegisteredPath(
  signal?: AbortSignal,
): Promise<string> {
  const root = process.env.SystemRoot;
  if (!root || !win32.isAbsolute(root))
    throw new Error('Windows system root unavailable');
  const executable = win32.join(
    root,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const { stdout } = await promisify(execFile)(
    executable,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      READ_REGISTERED_PATH,
    ],
    { signal, windowsHide: true, timeout: 3000, maxBuffer: 128 * 1024 },
  );
  const paths: unknown = JSON.parse(stdout);
  if (
    !Array.isArray(paths) ||
    paths.length !== 2 ||
    paths.some((value) => value !== null && typeof value !== 'string')
  )
    throw new Error('Invalid Windows registered Path');
  return paths.join(';');
}

export function supplementWindowsPath(
  env: NodeJS.ProcessEnv,
  registered: string,
): void {
  const key =
    Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'Path';
  const inherited = env[key] ?? '';
  const seen = new Set(inherited.split(';').map(pathIdentity));
  const additions: string[] = [];
  for (const entry of registered.split(';')) {
    // A relative registry entry would resolve against each task's checkout.
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!win32.isAbsolute(directory)) continue;
    const identity = pathIdentity(directory);
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    additions.push(directory);
  }
  if (additions.length)
    env[key] = [inherited, ...additions].filter(Boolean).join(';');
}

function pathIdentity(entry: string): string {
  return entry
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .replaceAll('/', '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}
