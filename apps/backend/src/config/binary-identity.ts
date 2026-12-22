import { realpath, stat } from 'node:fs/promises';

/** Follow launcher symlinks and detect in-place upgrades without running the CLI. */
export async function binaryIdentity(binary: string): Promise<string | null> {
  try {
    const path = await realpath(binary);
    const file = await stat(path);
    return `${path}:${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`;
  } catch {
    return null;
  }
}
