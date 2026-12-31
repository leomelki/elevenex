import { X509Certificate } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { createSecureContext } from 'node:tls';
import { object, port, text } from '../remote/validation';

export interface PhoneSettings {
  readonly origin: string;
  readonly listen: string;
  readonly port: number;
  readonly cert: Buffer;
  readonly key: Buffer;
  readonly expires: number;
}

/** Never resolve a name to decide which of the host's interfaces to expose. */
function privateAddress(value: string): boolean {
  if (isIP(value) === 6) return value === '::1' || /^f[cd][0-9a-f]{2}:/i.test(value) && !value.includes('%');
  return isIP(value) === 4 && /^(?:127\.0\.0\.1$|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(value);
}

async function smallFile(path: string, limit: number, privateKey = false): Promise<Buffer> {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path)) throw new Error('Use an absolute local file path.');
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error('Invalid phone configuration file.');
    if (privateKey && process.platform !== 'win32' && (stat.mode & 0o077))
      throw new Error('Only the desktop user may read the private key.');
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== stat.size) throw new Error('The phone configuration changed.');
    return bytes;
  } finally { await handle.close(); }
}

/** Loading settings never starts a listener. Both direct and proxy hops use TLS. */
export async function readPhoneSettings(path: string): Promise<PhoneSettings> {
  const raw = object(JSON.parse((await smallFile(path, 16 * 1024)).toString('utf8')),
    ['origin', 'listen', 'port', 'certificate', 'privateKey']);
  const origin = text(raw['origin'], 320);
  const url = new URL(origin);
  const name = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || origin !== url.origin || url.port === '0' ||
      (isIP(name) ? !privateAddress(name) : name.split('.').some(label => !/^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label))))
    throw new Error('Use one exact HTTPS origin.');
  const listen = raw['listen'] === undefined ? '127.0.0.1' : text(raw['listen'], 64);
  const publicPort = Number(url.port || 443);
  const bound = raw['port'] === undefined ? publicPort : port(raw['port']);
  if (!privateAddress(listen) || (listen !== '127.0.0.1' && listen !== '::1' && (bound !== publicPort || isIP(name) && name !== listen)))
    throw new Error('Choose a single private address.');
  const [cert, key] = await Promise.all([
    smallFile(text(raw['certificate'], 4096), 128 * 1024),
    smallFile(text(raw['privateKey'], 4096), 32 * 1024, true),
  ]);
  const leaf = new X509Certificate(cert);
  const expires = Date.parse(leaf.validTo);
  const match = isIP(name) ? leaf.checkIP(name) : leaf.checkHost(name, { subject: 'never', wildcards: false });
  if (!match || !(Date.parse(leaf.validFrom) <= Date.now() && expires > Date.now()))
    throw new Error('The certificate must be current and name this host exactly.');
  // Reject malformed chains and mismatched private keys before asking for access.
  createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
  return { origin, listen, port: bound, cert, key, expires };
}
