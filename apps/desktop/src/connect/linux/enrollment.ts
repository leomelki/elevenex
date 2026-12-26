import { EventEmitter, once } from 'node:events';
import type { ConnectState } from '@elevenex/shared';
import { ConnectAccount } from '../account';
import { validId } from '../identity';

type Store = ConstructorParameters<typeof ConnectAccount>[0]['store'];

interface Enrollment {
  readonly store: Store;
  readonly name: string;
  readonly provider: 'google' | 'github';
  readonly expectedAccount?: string;
  readonly open: (url: string, id: string) => Promise<void>;
  readonly compare: (code: string, id: string) => Promise<string>;
  readonly signal: AbortSignal;
}

/** Never serve during login. In particular, OAuth can select an unintended
 * account and make this server its first computer. Stage the new identity in
 * memory until the account, device and both approvals have been checked. */
export async function enroll(options: Enrollment): Promise<string> {
  const { signal, store, expectedAccount, provider } = options;
  const previous = await store.load();
  if (previous && expectedAccount) throw new Error('Already enrolled on this server');
  let staged = previous;
  let opened: string | undefined;
  const events = new EventEmitter();
  const account = new ConnectAccount({
    name: options.name, service: 'manage',
    store: { load: async () => previous, save: async value => { staged = value; } },
    incoming: stream => stream.destroy(),
    changed: () => events.emit('change'),
    open: async (url, id) => {
      opened = id;
      await options.open(url, id);
    },
  });
  let confirmed: string | undefined;
  try {
    signal.throwIfAborted();
    if (previous) await account.load();
    else await account.action({ kind: 'sign-in', provider });
    for (;;) {
      signal.throwIfAborted();
      const state = account.snapshot();
      if (state.phase === 'signed-out' || (expectedAccount && state.account && state.account !== expectedAccount))
        throw new Error('Connect account unavailable or changed');
      if (state.phase === 'online' || state.phase === 'pending') {
        const id = state.devices.find(device => device.local)?.id;
        if (!validId(id) || !state.account || (!previous && (id !== opened || !state.account.startsWith(provider + ':'))) ||
            (expectedAccount && state.account !== expectedAccount) || (confirmed && confirmed !== state.code))
          throw new Error('Unexpected Connect enrollment');
        if (state.phase === 'online') {
          if (!staged || (!previous && expectedAccount && !confirmed)) throw new Error('Missing device approval');
          if (!previous) await store.save(staged);
          return id;
        }
        if (!confirmed && !state.confirmed && state.code) {
          const code = await options.compare(state.code, id);
          signal.throwIfAborted();
          if (code !== state.code) throw new Error('Device comparison failed');
          await account.action({ kind: 'confirm', code });
          confirmed = code;
          continue;
        }
      }
      await once(events, 'change', { signal });
    }
  } catch (error) {
    // Don't revoke an existing membership on a failed upgrade.
    if (!previous && staged) await account.action({ kind: 'sign-out' }).catch(() => undefined);
    throw error;
  } finally { account.dispose(); }
}

/** A terminal may itself have created the account before any desktop joined. */
export async function approve(account: ConnectAccount, events: EventEmitter, signal: AbortSignal,
  compare: (state: ConnectState) => Promise<string>): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const state = account.snapshot();
    if (state.phase === 'signed-out' || state.phase === 'pending') throw new Error('Sign in first');
    if (state.phase === 'online' && state.devices.some(device => device.pending)) {
      const code = await compare(state);
      signal.throwIfAborted();
      const matches = state.devices.filter(device => !device.local && device.pending && device.code === code);
      const device = matches[0];
      if (!device || matches.length !== 1) throw new Error('Device comparison failed');
      await account.action({ kind: 'approve', id: device.id, code });
      return;
    }
    await once(events, 'change', { signal });
  }
}
