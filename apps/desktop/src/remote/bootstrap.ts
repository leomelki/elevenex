import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { EngineUsage, RemoteHost, RemoteStage } from '@elevenex/shared';
import type { DownloadProgress } from '../backend/download';
import type { Ask } from './askpass';
import { followBridge } from './bridge';
import type { EngineFiles } from './engine-files';
import { LocalNetworkBlocked, RemoteError, failure, sshFailure } from './failure';
import { posixInstaller, windowsInstaller } from './install';
import { Link } from './link';
import { localNetworkBlocked, type LocalNetworkTarget } from './local-network';
import type { FindEngine } from './release';
import { Setup, windowsLaunchFailure } from './setup';
import { spawnSsh } from './ssh';
import type { SshAuthentication } from './ssh-authentication';
import { remoteTransport, type RemoteTransport } from './transport';

export type { RemoteTransport } from './transport';
export type RemoteShell = 'posix' | 'windows';

export interface ConnectOptions {
  /** What this machine turned out to have last time. */
  readonly remoteShell?: RemoteShell;
  readonly host: RemoteHost;
  readonly engines: FindEngine;
  readonly files: Pick<EngineFiles, 'path'>;
  /** Development only: a home of its own on every machine, and always the engine that was built last. */
  readonly namespace?: string;
  readonly helper: string;
  readonly signal: AbortSignal;
  readonly interactive: boolean;
  readonly ask: Ask;
  readonly progress: (stage: RemoteStage, progress?: DownloadProgress) => void;
  /** OpenSSH login progress before the remote shell reports its platform. */
  readonly authentication?: (state: SshAuthentication) => void;
  /** Somebody uses an engine this app cannot talk to. `update` does not wait for them. */
  readonly waiting?: (usage: EngineUsage, update: () => void) => void;
  /** The local environment for OpenSSH and the config commands it runs; defaults to process.env. */
  readonly environment?: (signal: AbortSignal) => Promise<NodeJS.ProcessEnv>;
  /** Bypass shared SSH masters for this attempt. */
  readonly independent?: boolean;
  /** Process boundary injection for native failure-path tests; never exposed over IPC. */
  readonly spawn?: typeof spawnSsh;
  /** Classifies a macOS Local Network privacy block from SSH output; injectable for tests. */
  readonly localNetworkBlocked?: (stderr: string) => Promise<LocalNetworkTarget | undefined>;
}

const LEAVE = 500;

class OtherShell extends Error {}

/** OpenSSH itself exits with 255. Anything else before our script said a word
 * means that the account has another kind of shell. Its message is in the
 * language of that machine. */
function hasOtherShell(shell: RemoteShell, code: number | null, stderr: string): boolean {
  if (code === 127 || code === 9009 || code === 49) return true;
  if (code !== 1) return false;
  return shell === 'posix'
    ? /(?:^|\n)\s*(?:['"‘’“”«]\s*sh\s*['"‘’“”»]|sh\s*:)/i.test(stderr)
    : /(?:^|\n)\s*(?:['"‘’“”«]\s*powershell\.exe\s*['"‘’“”»]|powershell\.exe\s*:)/i.test(stderr);
}

export async function connectRemote(options: ConnectOptions): Promise<RemoteTransport> {
  const first = options.remoteShell ?? 'posix';
  for (const shell of [first, first === 'posix' ? 'windows' : 'posix'] as const) {
    options.signal.throwIfAborted();
    try { return await connectShell(options, shell); }
    catch (error) { if (!(error instanceof OtherShell)) throw error; }
  }
  throw failure('discovery', 'compatibility', 'This server needs a POSIX shell on Linux or macOS, or PowerShell 5.1 on Windows.', 'install-prerequisites');
}

async function connectShell(options: ConnectOptions, remoteShell: RemoteShell): Promise<RemoteTransport> {
  const cancellation = new AbortController();
  const signal = AbortSignal.any([options.signal, cancellation.signal]);
  const nonce = randomBytes(16).toString('hex');
  const { command, payload } = (remoteShell === 'windows' ? windowsInstaller : posixInstaller)(nonce, 'bridge', options.namespace);
  const environment = await options.environment?.(signal);
  const ssh = await (options.spawn ?? spawnSsh)(options.host, command, options.ask, options.interactive, signal, options.helper, options.authentication, environment, options.independent)
    .catch((error: unknown) => {
      if (error instanceof RemoteError) throw error;
      throw sshFailure(error instanceof Error ? error.message : '', 'authentication');
    });
  const { stdin, stdout } = ssh.child;
  stdin.on('error', () => undefined);
  stdin.write(payload);

  const setup = new Setup(options, stdin, signal);
  const ended = ssh.exited.then(async () => {
    const stderr = ssh.diagnostics();
    if (remoteShell === 'windows' && setup.stage === 'runtime') {
      const marker = new RegExp(`^ELX:${nonce}:(failed:run[^\\r\\n]{0,20})$`, 'm').exec(stderr);
      const launch = marker?.[1] && windowsLaunchFailure(marker[1]);
      if (launch) throw launch;
    }
    if (setup.stage === 'authentication') {
      if (hasOtherShell(remoteShell, ssh.child.exitCode, stderr) || setup.isWindows) throw new OtherShell();
      // Before the remote shell answered, a macOS privacy block looks like an ordinary outage.
      const blocked = await (options.localNetworkBlocked ?? localNetworkBlocked)(stderr);
      if (blocked) throw new LocalNetworkBlocked(blocked, setup.stage);
    }
    throw sshFailure(stderr, setup.stage);
  });
  ended.catch(() => undefined);
  try {
    return await Promise.race([ended, aborted(signal), (async () => {
      await setup.follow(stdout, nonce);
      const bridge = followBridge(news => new Link(stdout, stdin, news), {
        waiting: options.waiting, gone: () => ended,
      });
      const { background, version, signedOut } = await bridge.ready;
      return remoteTransport({
        link: bridge.link, version, background, signedOut, remoteShell,
        ...(setup.target?.startsWith('linux-') ? { connectEnrollment: true as const } : {}),
        stop: async () => {
          // The bridge leaves when its input ends, and SSH with it.
          stdin.end();
          await Promise.race([ssh.exited, delay(LEAVE, undefined, { signal })]).catch(() => undefined);
          cancellation.abort();
          await ssh.stop();
        },
      });
    })()]);
  } catch (error) { cancellation.abort(); await ssh.stop(); throw error; }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
