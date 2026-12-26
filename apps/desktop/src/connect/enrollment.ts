import type { RemoteHost } from '@elevenex/shared';
import type { RemoteManagerOptions } from '../remote/manager';
import { spawnSsh } from '../remote/ssh';
import { object } from '../remote/validation';
import { loginUrl } from './account';
import { comparison, validId } from './identity';
import { linuxEnrollment } from './linux/bootstrap';

export async function enroll(host: RemoteHost, options: RemoteManagerOptions, account: string, signal: AbortSignal,
  open: (url: string) => Promise<void>, progress: (code: string, deviceId: string) => void): Promise<string> {
  const { command, payload } = await linuxEnrollment(await options.release(), account.startsWith('github:') ? 'github' : 'google', options.developmentNamespace, account);
  const environment = await options.environment?.(signal);
  signal.throwIfAborted();
  const ssh = await spawnSsh(host, command, async () => null, false, signal, options.helper, undefined, environment);
  let device: string | undefined;
  let confirmed = false;
  let ready = false;
  try {
    ssh.child.stdin.on('error', () => { void ssh.stop(); });
    ssh.child.stdin.write(payload);
    let buffer = '';
    for await (const chunk of ssh.child.stdout) {
      buffer += chunk.toString('utf8');
      if (buffer.length > 4096) throw new Error('Invalid enrollment response');
      while (buffer.includes('\n')) {
        signal.throwIfAborted();
        const end = buffer.indexOf('\n');
        const { type, url, code, id } = object(JSON.parse(buffer.slice(0, end)), ['type', 'url', 'code', 'id']);
        buffer = buffer.slice(end + 1);
        if (!validId(id) || (device && device !== id) || ready) throw new Error('Unexpected machine');
        if (type === 'open' && !device && loginUrl(url)) {
          device = id;
          progress(comparison(id), id);
          await open(url);
        } else if (type === 'confirm' && device && !confirmed && typeof code === 'string' && /^[A-F0-9]{4}(-[A-F0-9]{4}){3}$/.test(code)) {
          // Confirm the code from our trusted SSH channel. The desktop user
          // independently approves the matching account entry before activation.
          progress(code, id);
          ssh.child.stdin.write(code + '\n');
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
