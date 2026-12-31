import { createPrivateKey, X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { createSecureContext } from 'node:tls';
import { object, port, text } from '../remote/validation';

interface Address {
  readonly origin: string;
  readonly listen: string;
  readonly port: number;
}

/** Only this form belongs on disk. A running host needs no file paths. */
export interface PhoneConfiguration extends Address {
  readonly certificate: string;
  readonly privateKey: string;
}

export interface PhoneSettings extends Address {
  readonly cert: Buffer;
  readonly key: Buffer;
  readonly expires: number;
}

/** Only these fixed messages may leave main. Parse and OS errors can include file contents. */
export class PhoneSettingsError extends Error {}

export const settingsLimit = 16 * 1024;
export const loopback = (value: string) => value === '127.0.0.1' || value === '::1';

/** Never resolve a name to decide which of the host's interfaces to expose. */
export function privateAddress(value: string): boolean {
  if (isIP(value) === 6) return value === '::1' || /^f[cd][0-9a-f]{2}:/i.test(value) && !value.includes('%');
  return isIP(value) === 4 && /^(?:127\.0\.0\.1$|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(value);
}

/** Normalize the long form printed by X509Certificate and some VPN adapters. */
export function numericAddress(value: string): string {
  return isIP(value) === 6 ? new URL('https://[' + value + ']').hostname.slice(1, -1) : value;
}

function localPath(path: string): boolean {
  return isAbsolute(path) && !/^[/\\]{2}/.test(path) &&
    (process.platform !== 'win32' || /^[a-z]:[/\\][^:]*$/i.test(path));
}

async function smallFile(path: string, limit: number, privateKey = false): Promise<Buffer> {
  if (!localPath(text(path, 4096))) throw new PhoneSettingsError('Choose a local file on this computer.');
  const resolved = await realpath(path);
  if (!localPath(resolved)) throw new PhoneSettingsError('Choose a local file on this computer.');
  // Opening a FIFO for reading could otherwise leave a picker waiting forever.
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid phone configuration file.');
    if (privateKey && process.platform !== 'win32' && (stat.mode & 0o077))
      throw new PhoneSettingsError('Restrict the private key to your account (mode 0600), then choose it again.');
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== stat.size) throw new Error('The phone configuration changed.');
    return bytes;
  } finally { await handle.close(); }
}

export function readSettingsFile(path: string): Promise<Buffer> {
  return smallFile(path, settingsLimit);
}

function dnsName(value: string): boolean {
  return value.length <= 253 && value.split('.').every(label => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label));
}

export function configuration(value: unknown): PhoneConfiguration {
  const raw = object(value, ['origin', 'listen', 'port', 'certificate', 'privateKey']);
  const origin = text(raw['origin'], 320);
  const url = new URL(origin);
  const name = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || origin !== url.origin || url.port === '0' || !(isIP(name) ? privateAddress(name) : dnsName(name)))
    throw new PhoneSettingsError('Use one exact HTTPS address with no path, sign-in details or trailing slash.');
  const listen = raw['listen'] === undefined ? '127.0.0.1' : text(raw['listen'], 64);
  const publicPort = Number(url.port || 443);
  const bound = raw['port'] === undefined ? publicPort : port(raw['port']);
  if (!privateAddress(listen) || (!loopback(listen) && (bound !== publicPort || isIP(name) && name !== listen)))
    throw new PhoneSettingsError('Choose a single private interface. A direct IP address and port must match the phone address.');
  return { origin, listen: numericAddress(listen), port: bound, certificate: text(raw['certificate'], 4096), privateKey: text(raw['privateKey'], 4096) };
}

export async function readCertificate(path: string) {
  try {
    const cert = await smallFile(path, 128 * 1024);
    if (!cert.includes('-----BEGIN CERTIFICATE-----') || cert.includes('PRIVATE KEY-----')) throw new Error();
    const leaf = new X509Certificate(cert);
    const expires = Date.parse(leaf.validTo);
    if (!(Date.parse(leaf.validFrom) <= Date.now() && expires > Date.now()))
      throw new PhoneSettingsError('The certificate is expired or not yet valid. Check the clock or choose a current chain.');
    createSecureContext({ cert, minVersion: 'TLSv1.2' });
    return { cert, leaf, expires };
  } catch (error) {
    if (error instanceof PhoneSettingsError) throw error;
    throw new PhoneSettingsError('Choose a readable PEM certificate chain (up to 128 KiB), server certificate first, with the key in a separate file.');
  }
}

function matches(leaf: X509Certificate, name: string) {
  return isIP(name) ? leaf.checkIP(name) : leaf.checkHost(name, { subject: 'never', wildcards: false });
}

/** SAN text is a source of suggestions only. Check each against the actual
 * certificate and keep localhost out of the phone's address picker. */
export function certifiedNames(leaf: X509Certificate): string[] {
  const names = new Set<string>();
  for (const entry of leaf.subjectAltName?.split(', ') ?? []) {
    let name: string;
    if (entry.startsWith('DNS:')) {
      name = entry.slice(4).toLowerCase();
      if (!dnsName(name) || /(^|\.)localhost$/.test(name) || isIP(name)) continue;
      try { if (new URL('https://' + name).hostname !== name) continue; } catch { continue; }
    } else if (entry.startsWith('IP Address:')) {
      name = entry.slice(11);
      if (!privateAddress(name) || loopback(name)) continue;
      name = numericAddress(name);
    } else continue;
    if (!names.has(name) && matches(leaf, name)) names.add(name);
    if (names.size === 128) break;
  }
  return [...names];
}

export async function readMatchingKey(cert: Buffer, path: string): Promise<Buffer> {
  let key: Buffer | undefined;
  try {
    key = await smallFile(path, 32 * 1024, true);
    if (!new X509Certificate(cert).checkPrivateKey(createPrivateKey(key)))
      throw new PhoneSettingsError('This key doesn’t match the certificate. Choose its matching PEM key.');
    // Both setup and manual settings must pass the server's own TLS checks.
    createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
    return key;
  } catch (error) {
    key?.fill(0);
    if (error instanceof PhoneSettingsError) throw error;
    throw new PhoneSettingsError('Choose a readable, unencrypted PEM private key (up to 32 KiB).');
  }
}

/** Loading settings never starts a listener. Both direct and proxy hops use TLS. */
export async function loadPhoneSettings({ origin, listen, port: bound, certificate, privateKey }: PhoneConfiguration): Promise<PhoneSettings> {
  const { cert, leaf, expires } = await readCertificate(certificate);
  if (!matches(leaf, new URL(origin).hostname.replace(/^\[|\]$/g, '')))
    throw new PhoneSettingsError('Choose a certificate that names the exact DNS name or private IP. A wildcard or common name alone won’t work.');
  const key = await readMatchingKey(cert, privateKey);
  return { origin, listen, port: bound, cert, key, expires };
}

export async function readPhoneSettings(path: string): Promise<PhoneSettings> {
  return loadPhoneSettings(configuration(JSON.parse((await readSettingsFile(path)).toString('utf8'))));
}
