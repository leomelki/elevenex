import type { ConnectDevice } from '@elevenex/shared';
import { object, text } from '../remote/validation';
import { grantRoot, pairingCode, validId } from './identity';

interface Entry {
  readonly id: string;
  readonly name: string;
  readonly host: ConnectDevice['host'];
  readonly grant: string | null;
  readonly pending: boolean;
  readonly online: boolean;
}

export interface Directory {
  readonly account: string;
  readonly root: string;
  readonly self: Entry;
  readonly devices: ConnectDevice[];
}

export function directory(input: unknown, local: string, pin?: { account: string; root: string }): Directory {
  const value = object(input, ['account', 'devices']);
  const account = text(value['account'], 128);
  const items = value['devices'];
  if (!/^(google|github):[0-9]+$/.test(account) || !Array.isArray(items) || !items.length || items.length > 32) throw new Error('Invalid directory');
  const entries = items.map((item: unknown): Entry => {
    const { id, name, grant, pending, online, host } = object(item, ['id', 'name', 'grant', 'pending', 'online', 'host']);
    if (host != null && (pending || host !== 'desktop' && host !== 'server')) throw new Error('Invalid host role');
    if (!validId(id) || typeof pending !== 'boolean' || typeof online !== 'boolean' ||
        (grant !== null && (typeof grant !== 'string' || pending))) throw new Error('Invalid device');
    const label = text(name, 160);
    if (/[\p{Cc}\p{Cf}]/u.test(label)) throw new Error('Invalid device name');
    return { id, name: label, grant, pending, host: host ?? null, online: !!host && online };
  });
  const self = entries.find(entry => entry.id === local);
  if (!self || new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error('Unexpected directory');
  let root: string | undefined;
  for (const entry of entries) {
    if (entry.pending) continue;
    const signer = grantRoot(account, entry.id, entry.grant);
    if (root && root !== signer) throw new Error('Mismatched device groups');
    root = signer;
  }
  if (!root || (pin && (account !== pin.account || root !== pin.root))) throw new Error('Account identity changed');
  const devices = entries.map(({ id, name, pending, host, online }) =>
    ({ id, name, pending, host, online, local: id === local, code: pairingCode(account, root, id) }));
  return { account, root, self, devices };
}
