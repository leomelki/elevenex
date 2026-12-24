import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const TILDE = process.platform === 'win32' ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/;

/** The folder Pi keeps its credentials, models and settings in. */
export function piAgentDirectory(env: NodeJS.ProcessEnv = process.env): string {
  // Pi expands a leading tilde itself, so the shell may have left it in place.
  const configured = env.PI_CODING_AGENT_DIR?.replace(TILDE, homedir);
  return configured ? resolve(configured) : join(homedir(), '.pi', 'agent');
}
