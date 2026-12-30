import { join } from 'node:path';

/**
 * The installer carries the engine. In development the launcher builds it and
 * says where: Windows keeps a running program from being replaced, so every
 * build has a place of its own.
 */
export function engineBinary(isPackaged: boolean, resources: string, env: NodeJS.ProcessEnv = process.env): string {
  if (isPackaged) return join(resources, 'engine', process.platform === 'win32' ? 'elevenex-engine.exe' : 'elevenex-engine');
  const built = env['ELEVENEX_DESKTOP_DEV_ENGINE'];
  if (!built) throw new Error('There is no engine to start. Run the app with pnpm desktop:dev.');
  return built;
}
