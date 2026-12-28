import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { failure } from './failure';
import { engineFile, type EngineFile, type FindEngine } from './release';

/**
 * The launcher says which script builds engines for other computers. It runs when
 * a machine is connected that needs one: the first time takes minutes, and
 * afterwards Cargo only compiles what has changed.
 */
export function developmentEngines(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): {
  readonly engines: FindEngine;
  /** Databases of a release and of other checkouts are never touched. */
  readonly namespace: string;
} | undefined {
  const script = env['ELEVENEX_DESKTOP_DEV_ENGINES'], namespace = env['ELEVENEX_DESKTOP_DEV_NAMESPACE'];
  if (isPackaged || !script || !namespace) return undefined;
  if (!/^[a-f0-9]{32}$/.test(namespace)) throw new Error('Invalid name for a development workspace');
  const builds = new Map<string, Promise<EngineFile>>();
  const build = async (target: string): Promise<EngineFile> => {
    const { stdout } = await promisify(execFile)(process.execPath, [script, target],
      { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }).catch((error: Error & { stderr?: string }) => {
      console.error(error.stderr ?? error);
      throw failure('discovery', 'compatibility', `The engine for ${target} could not be built. The terminal of pnpm desktop:dev says why.`, 'retry');
    });
    return engineFile(JSON.parse(stdout.trim().split('\n').at(-1)!));
  };
  return {
    namespace,
    engines: target => {
      const running = builds.get(target) ?? build(target).finally(() => builds.delete(target));
      builds.set(target, running);
      return running;
    },
  };
}
