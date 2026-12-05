import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const READ_REGISTERED_PATH = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  "ConvertTo-Json -Compress -InputObject @([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'))",
].join('\n');

async function readRegisteredPath(): Promise<string> {
  const root = process.env.SystemRoot;
  if (!root || !win32.isAbsolute(root)) return '';
  const executable = win32.join(
    root,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const { stdout } = await execFileAsync(
    executable,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      READ_REGISTERED_PATH,
    ],
    { windowsHide: true, timeout: 3000, maxBuffer: 128 * 1024 },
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

/** Supplement the inherited Path without running the user's profiles twice. */
export class WindowsTerminalPath {
  private inFlight?: Promise<string>;

  constructor(private readonly read = readRegisteredPath) {}

  async supplement(env: NodeJS.ProcessEnv): Promise<void> {
    const registered = await (this.inFlight ??= this.read()
      .catch(() => '')
      .finally(() => {
        this.inFlight = undefined;
      }));
    if (!registered) return;

    const key =
      Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'Path';
    const inherited = env[key] ?? '';
    const seen = new Set(inherited.split(';').map(pathIdentity));
    const additions: string[] = [];
    for (const entry of registered.split(';')) {
      const identity = pathIdentity(entry);
      if (!identity || seen.has(identity)) continue;
      seen.add(identity);
      additions.push(entry);
    }
    if (additions.length)
      env[key] = [inherited, ...additions].filter(Boolean).join(';');
  }
}

function pathIdentity(entry: string): string {
  return entry
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .replaceAll('/', '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}
