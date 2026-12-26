import { EventEmitter, once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ConnectAccount } from '../account';
import { comparison } from '../identity';
import { LinuxBridges } from './bridge';
import { approve, enroll } from './enrollment';
import { LinuxStore } from './store';

async function readCode(signal: AbortSignal): Promise<string> {
  let input = '';
  while (!input.includes('\n')) {
    const [chunk] = await once(process.stdin, 'data', { signal });
    if (!Buffer.isBuffer(chunk) || chunk.length + input.length > 21) throw new Error('Invalid approval');
    input += chunk.toString('utf8');
  }
  if (!/^[0-9A-F]{4}(?:-[0-9A-F]{4}){3}\r?\n$/.test(input)) throw new Error('Invalid approval');
  return input.trimEnd();
}

async function main(): Promise<void> {
  process.umask(0o077);
  const [mode, root, client, tag, version, provider, stage] = process.argv.slice(2);
  const expected = mode === 'enroll' ? process.env['EX11_ACCOUNT'] || undefined : undefined;
  if (process.platform !== 'linux' || !root || !client || !tag || !version ||
      !/^[0-9a-f]{64}$/.test(client) || !/^[0-9a-f]{40}$/.test(version) ||
      !new RegExp(`^runtime-(?:pr-[1-9]\\d*-)?${version}$`).test(tag)) throw new Error('Invalid Connect release');
  const base = join(root, 'connect');
  const store = new LinuxStore(base);
  const name = hostname().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 160) || 'Linux';
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  for (const event of signals) process.once(event, stop);
  const interactive = mode === 'approve' || mode === 'enroll';
  const signal = interactive ? AbortSignal.any([lifetime.signal, AbortSignal.timeout(600000)]) : lifetime.signal;
  process.stdout.once('error', stop);
  if (interactive) {
    if (!expected && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error('Use an interactive terminal');
    process.stdin.once('end', stop);
    process.stdin.once('error', stop);
    process.stdin.resume();
  }
  const bridges = new LinuxBridges(root, {
    executable: process.execPath, installation: join(root, 'runtimes', tag + '-linux-' + process.arch),
    runtime: join(root, 'clients', client, 'runtime.js'), version,
  });
  let account: ConnectAccount | undefined;
  try {
    if (mode === 'enroll') {
      if (!stage || (provider !== 'github' && provider !== 'google')) throw new Error('Invalid enrollment');
      const id = await enroll({
        store, name, provider, signal, expectedAccount: expected,
        open: async (url, id) => {
          process.stdout.write(expected ? JSON.stringify({ type: 'open', url, id }) + '\n' :
            `Open this link in your browser and check the sign-in code ${comparison(id)}\n${url}\n`);
        },
        compare: async (code, id) => {
          process.stdout.write(expected ? JSON.stringify({ type: 'confirm', code, id }) + '\n' :
            `Check ${code} on your approved device. If it matches, approve there and type the matching code here.\n`);
          return readCode(signal);
        },
      });
      // Only the public id crosses the installation boundary. The shell
      // reports readiness after systemd accepts the unit and starts it.
      if (expected) await writeFile(join(stage, 'ready'), JSON.stringify({ type: 'ready', id }) + '\n', { mode: 0o600, flag: 'wx' });
      return;
    }
    const events = new EventEmitter();
    account = new ConnectAccount({
      store, name, service: mode === 'serve' ? 'host' : 'manage', changed: () => events.emit('change'),
      incoming: stream => mode === 'serve' ? bridges.accept(stream) : stream.destroy(),
      open: async () => { throw new Error('Interactive sign-in required'); },
    });
    await account.load();
    if (account.snapshot().phase === 'signed-out') throw new Error('No Connect account');
    if (mode === 'sign-out') await account.action({ kind: 'sign-out' });
    else if (mode === 'approve') {
      process.stdout.write('Waiting for a new device to sign in...\n');
      await approve(account, events, signal, async state => {
        for (const device of state.devices) if (device.pending) process.stdout.write(`${device.code}  ${device.name}\n`);
        process.stdout.write('Type the code matching the device you want to approve.\n');
        return readCode(signal);
      });
      process.stdout.write('Device approved.\n');
    } else if (mode === 'serve') {
      while (!signal.aborted && account.snapshot().phase !== 'signed-out')
        await once(events, 'change', { signal }).catch(error => { if (!signal.aborted) throw error; });
    } else throw new Error('Invalid Connect command');
  } finally {
    account?.dispose();
    await bridges.dispose();
    process.stdout.off('error', stop);
    for (const event of signals) process.off(event, stop);
    if (interactive) {
      process.stdin.pause();
      process.stdin.off('end', stop);
      process.stdin.off('error', stop);
    }
  }
}

if (require.main === module) void main().catch(() => {
  // Never send an OAuth URL, remote response, or exception to the journal.
  process.stderr.write('Connect failed. Check sign-in, approval, connectivity and private file permissions.\n');
  process.exitCode = 1;
});
