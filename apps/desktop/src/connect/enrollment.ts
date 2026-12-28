import { randomBytes } from 'node:crypto';
import type { RemoteHost } from '@elevenex/shared';
import type { RemoteManagerOptions } from '../remote/manager';
import { posixInstaller } from '../remote/install';
import { Setup } from '../remote/setup';
import { spawnSsh } from '../remote/ssh';
import { object } from '../remote/validation';
import { loginUrl } from './account';
import { comparison, validId } from './identity';

/** What the server says to the person. */
export class EnrollmentRefused extends Error {}

/**
 * Join a Linux server to the account of this computer, over SSH. The server makes
 * its own identity (`apps/engine/crates/connect`) and never gets one from here.
 * It says `open`, `confirm`, `ready` or `failed`, a line of JSON each, and hears the
 * account and then the code that the person compared.
 */
export async function enroll(host: RemoteHost, options: RemoteManagerOptions, account: string, signal: AbortSignal,
  open: (url: string) => Promise<void>, progress: (code: string, deviceId: string) => void): Promise<string> {
  const nonce = randomBytes(16).toString('hex');
  const { command, payload } = posixInstaller(nonce, 'connect enroll --from-desktop', options.namespace);
  const environment = await options.environment?.(signal);
  signal.throwIfAborted();
  const ssh = await spawnSsh(host, command, async () => null, false, signal, options.helper, undefined, environment);
  const { stdin, stdout } = ssh.child;
  let device: string | undefined, confirmed = false, ready = false;
  try {
    stdin.on('error', () => { void ssh.stop(); });
    stdin.write(payload);
    await Promise.race([new Setup({ engines: options.engines, files: options.files, progress: () => undefined }, stdin, signal).follow(stdout, nonce),
      ssh.exited.then(() => { throw new Error('The server ended the connection'); })]);
    stdin.write(JSON.stringify({ account }) + '\n');
    let heard = '';
    for await (const chunk of stdout) {
      heard += (chunk as Buffer).toString('utf8');
      if (heard.length > 4096) throw new Error('Invalid enrollment response');
      while (heard.includes('\n')) {
        signal.throwIfAborted();
        const end = heard.indexOf('\n');
        const { type, url, code, id, message } = object(JSON.parse(heard.slice(0, end)), ['type', 'url', 'code', 'id', 'message']);
        heard = heard.slice(end + 1);
        if (type === 'failed' && typeof message === 'string') throw new EnrollmentRefused(message.slice(0, 500));
        if (!validId(id) || (device && device !== id) || ready) throw new Error('Unexpected machine');
        if (type === 'open' && !device && loginUrl(url)) {
          device = id;
          progress(comparison(id), id);
          await open(url);
        } else if (type === 'confirm' && device && !confirmed && typeof code === 'string' && /^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/.test(code)) {
          // The code came through SSH, which we trust. The person approves the
          // entry in the account that shows the same one.
          progress(code, id);
          stdin.write(code + '\n');
          confirmed = true;
        } else if (type === 'ready' && confirmed) ready = true;
        else throw new Error('Invalid enrollment response');
      }
    }
    await ssh.exited;
    signal.throwIfAborted();
    if (!ready || !device || ssh.child.exitCode !== 0) throw new Error('Could not enroll server');
    return device;
  } finally { await ssh.stop(); }
}
