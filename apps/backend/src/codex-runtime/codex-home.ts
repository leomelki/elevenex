import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** The folder Codex keeps its credentials, settings and conversations in. */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(homedir(), '.codex');
}
