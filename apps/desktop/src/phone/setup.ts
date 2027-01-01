import { X509Certificate } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { AtomicJsonFile } from '../atomic-json-file';
import { object } from '../remote/validation';
import {
  certifiedNames, configuration, loadPhoneSettings, loopback, numericAddress, PhoneSettingsError, privateAddress,
  readCertificate, readMatchingKey, readSettingsFile, settingsLimit, type PhoneSettings,
} from './config';

interface AddressChoice {
  readonly host: string;
  readonly listen: string;
  readonly proxy: boolean;
  readonly phonePort: string;
  readonly upstreamPort: string;
}

/** Everything the setup document can see. Even the file names stay in main. */
export interface SetupView {
  readonly replacing: boolean;
  readonly saved?: AddressChoice;
  readonly names: readonly string[];
  readonly expires?: number;
  readonly keyReady: boolean;
  readonly interfaces: readonly { readonly name: string; readonly address: string }[];
}

function privateInterfaces() {
  const found = new Map<string, string | null>();
  let interfaces;
  try { interfaces = networkInterfaces(); }
  catch { return []; } // Never guess a bind address. An explicit loopback proxy still works.
  for (const [label, rows] of Object.entries(interfaces)) {
    for (const { address, internal } of rows ?? []) {
      if (internal || loopback(address) || !privateAddress(address)) continue;
      const ip = numericAddress(address);
      // The server binds by IP. If two adapters claim it, that bind cannot
      // honor a choice of just one of them.
      if (!found.has(ip)) found.set(ip, label);
      else if (found.get(ip) !== label) found.set(ip, null);
    }
  }
  return [...found].flatMap(([address, label]) => label === null ? [] :
    [{ address, name: label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 80) }]);
}

function checkedPort(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535)
    throw new PhoneSettingsError('Use a port from 1 to 65535.');
  return Number(value);
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function snapshot(file: string): Promise<Buffer | undefined> {
  try { return await readSettingsFile(file); }
  catch (error) {
    if (missing(error)) return undefined;
    throw new PhoneSettingsError('Couldn’t read phone-host.json. Check that it is a local file up to 16 KiB and you have permission to read it.');
  }
}

/** A profile override or junction must never turn a checkout into a settings store. */
async function checkDestination(file: string) {
  let folder = await realpath(dirname(file));
  for (;;) {
    try {
      await lstat(join(folder, '.git'));
      throw new PhoneSettingsError('Use a desktop profile outside a Git checkout to save web browser settings.');
    } catch (error) { if (!missing(error)) throw error; }
    if (dirname(folder) === folder) break;
    folder = dirname(folder);
  }
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1)
      throw new PhoneSettingsError('This profile uses a linked settings file. Ask its administrator to change it.');
  } catch (error) { if (!missing(error)) throw error; }
}

/** One native menu invocation owns one draft. Paths come only from the saved
 * profile or the OS picker. The sheet can choose among checked addresses. */
export class PhoneSetup {
  private original?: Buffer;
  private saved?: AddressChoice;
  private chain?: { readonly path: string; readonly cert: Buffer; readonly names: string[]; readonly expires: number };
  private keyPath?: string;
  private interfaces = privateInterfaces();

  constructor(private readonly file: string) {}

  async load(): Promise<{ settings?: PhoneSettings; problem?: string }> {
    this.original = await snapshot(this.file);
    if (!this.original) return {};
    try {
      const config = configuration(JSON.parse(this.original.toString('utf8')));
      const settings = await loadPhoneSettings(config);
      const url = new URL(settings.origin);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const names = certifiedNames(new X509Certificate(settings.cert));
      if (names.includes(host)) {
        this.chain = { path: config.certificate, cert: settings.cert, expires: settings.expires, names };
        this.keyPath = config.privateKey;
        const proxy = loopback(settings.listen);
        this.saved = { host, listen: settings.listen, proxy, phonePort: url.port || '443',
          upstreamPort: proxy ? String(settings.port) : '7443' };
      }
      if (!loopback(settings.listen) && !this.interfaces.some(item => item.address === settings.listen)) {
        settings.key.fill(0);
        return { problem: 'The saved interface is unavailable. Reconnect and refresh, or choose another private interface.' };
      }
      return { settings };
    } catch (error) {
      return { problem: error instanceof PhoneSettingsError ? error.message :
        'The saved web browser settings are invalid. Choose replacement files here or cancel to keep the administrator’s file.' };
    }
  }

  view(): SetupView {
    return { replacing: !!this.original, saved: this.saved, names: this.chain?.names ?? [], expires: this.chain?.expires,
      keyReady: !!this.keyPath, interfaces: this.interfaces };
  }

  refresh(): void {
    this.interfaces = privateInterfaces();
  }

  /** Network changes can happen while either the picker or the start question is open. */
  verifyInterface(listen: string): void {
    if (loopback(listen)) return;
    const selected = this.interfaces.find(item => item.address === listen);
    this.refresh();
    if (!selected || !this.interfaces.some(item => item.address === listen && item.name === selected.name))
      throw new PhoneSettingsError('That interface is unavailable. Reconnect to your private network and refresh the list in Pair Web Browser.');
  }

  async chooseCertificate(path: string): Promise<void> {
    this.chain = undefined;
    this.keyPath = undefined;
    const { cert, leaf, expires } = await readCertificate(path);
    const names = certifiedNames(leaf);
    if (!names.length) throw new PhoneSettingsError('Choose a certificate with an exact DNS name or private IP in its subject alternative names. A wildcard or localhost won’t reach another device.');
    this.chain = { path, cert, expires, names };
  }

  async chooseKey(path: string): Promise<void> {
    this.keyPath = undefined;
    if (!this.chain) throw new PhoneSettingsError('Choose the certificate chain first.');
    const key = await readMatchingKey(this.chain.cert, path);
    key.fill(0);
    this.keyPath = path;
  }

  async save(choice: unknown, current: () => boolean): Promise<PhoneSettings> {
    const input = object(choice, ['host', 'listen', 'proxy', 'phonePort', 'upstreamPort']);
    const { host, listen, proxy } = input;
    if (!this.chain || !this.keyPath || typeof host !== 'string' || !this.chain.names.includes(host))
      throw new PhoneSettingsError('Choose a name on the certificate and its matching key.');
    if (typeof listen !== 'string' || proxy !== loopback(listen))
      throw new PhoneSettingsError('Choose a private interface for direct access or loopback for a private proxy.');
    this.verifyInterface(listen);
    const phonePort = checkedPort(input['phonePort']);
    const name = isIP(host) === 6 ? '[' + host + ']' : host;
    const config = configuration({
      origin: 'https://' + name + (phonePort === 443 ? '' : ':' + phonePort),
      listen, port: proxy ? checkedPort(input['upstreamPort']) : phonePort,
      certificate: this.chain.path, privateKey: this.keyPath,
    });
    let settings: PhoneSettings;
    try {
      settings = await loadPhoneSettings(config);
      if (!settings.cert.equals(this.chain.cert)) throw new PhoneSettingsError('The certificate changed. Choose the files again.');
    } catch (error) {
      this.chain = undefined;
      this.keyPath = undefined;
      throw error;
    }
    try {
      await checkDestination(this.file);
      const latest = await snapshot(this.file);
      if (latest ? !this.original || !latest.equals(this.original) : this.original !== undefined)
        throw new PhoneSettingsError('Web browser settings changed elsewhere. Cancel and open Pair Web Browser again to review them.');
      if (!current()) throw new PhoneSettingsError('Setup was cancelled.');
      await new AtomicJsonFile(this.file, settingsLimit).write(JSON.stringify(config, null, 2) + '\n');
      return settings;
    } catch (error) {
      settings.key.fill(0);
      if (error instanceof PhoneSettingsError) throw error;
      throw new PhoneSettingsError('Couldn’t save phone-host.json. Check space and write access in your desktop profile, then try again.');
    }
  }
}
