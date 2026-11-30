import { lookup } from 'node:dns/promises';
import { isIP, Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * macOS 15+ Local Network privacy blocks an app, and every process it spawns
 * (including `ssh` and ProxyCommand tools), from reaching addresses on the local
 * network until the user allows it. A blocked connect fails immediately with
 * EHOSTUNREACH, which OpenSSH reports as "No route to host": no packet is sent,
 * so the server and any SSH agent (1Password, Secretive, a security key) are
 * never reached. A terminal is unaffected because it has its own permission.
 * There is no API to read the permission, so infer it from that error for an
 * on-link or private address, and probe from this process to learn when it is
 * granted: main and its children share the same responsible app.
 */
export interface LocalNetworkTarget { readonly host: string; readonly port: number }

// OpenSSH (including each ProxyJump hop): "ssh: connect to host H port P: No route to host".
// macOS nc in a ProxyCommand: "nc: connectx to H port P (tcp) failed: No route to host".
const UNREACHABLE = /\bconnectx? to (?:host )?(\S{1,255}?) port (\d{1,5})\b[^\n]{0,64}?: No route to host/;

/** The destination OpenSSH or nc could not route to, if the client reported one. */
export function unreachableTarget(stderr: string): LocalNetworkTarget | undefined {
  const match = UNREACHABLE.exec(stderr);
  const port = Number(match?.[2]);
  if (!match?.[1] || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: match[1].replace(/^\[|\]$/g, ''), port };
}

type Interfaces = ReturnType<typeof networkInterfaces>;

/** Private, link-local and unique-local addresses, or any address on a subnet this computer is attached to. */
export function isLocalNetworkAddress(address: string, interfaces: Interfaces = networkInterfaces()): boolean {
  const family = isIP(address);
  if (family === 4) {
    const bytes = ipv4(address);
    if (!bytes) return false;
    const [a, b] = bytes as [number, number, number, number];
    if (a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 169 && b === 254 || a >= 224 && a <= 239) return true;
  } else if (family === 6) {
    const lower = address.toLowerCase().replace(/%.*$/, '');
    if (/^fe[89ab]/.test(lower) || /^f[cd]/.test(lower) || lower.startsWith('ff')) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) return isLocalNetworkAddress(mapped[1], interfaces);
  } else return false;
  return Object.values(interfaces).some(entries => entries?.some(entry => !entry.internal && sameSubnet(address, entry.address, entry.netmask)));
}

export interface LocalNetworkOptions {
  readonly platform?: NodeJS.Platform;
  readonly resolve?: (host: string) => Promise<readonly string[]>;
  readonly interfaces?: () => Interfaces;
}

/** The target macOS is most likely blocking for this app, or undefined for any other failure. */
export async function localNetworkBlocked(stderr: string, options: LocalNetworkOptions = {}): Promise<LocalNetworkTarget | undefined> {
  if ((options.platform ?? process.platform) !== 'darwin') return undefined;
  const target = unreachableTarget(stderr);
  if (!target) return undefined;
  // OpenSSH prints the configured HostName, which can be a name; resolve it once, bounded.
  const addresses = isIP(target.host) ? [target.host]
    : await Promise.race([(options.resolve ?? resolveAll)(target.host), delay(2000, [] as readonly string[], { ref: false })]).catch(() => [] as readonly string[]);
  const interfaces = (options.interfaces ?? networkInterfaces)();
  return addresses.some(address => isLocalNetworkAddress(address, interfaces)) ? target : undefined;
}

/**
 * Whether this process may reach the target. A connection or refusal proves
 * the packet left; only an immediate "no route" means it is still blocked. A
 * silent host is reported as reachable so SSH can explain its own timeout.
 */
export function probeLocalNetwork(target: LocalNetworkTarget, signal: AbortSignal, timeoutMs = 3000): Promise<boolean> {
  return new Promise(resolve => {
    const socket = new Socket();
    const finish = (reachable: boolean) => {
      signal.removeEventListener('abort', aborted);
      socket.destroy();
      resolve(reachable);
    };
    const aborted = () => finish(false);
    if (signal.aborted) { finish(false); return; }
    signal.addEventListener('abort', aborted, { once: true });
    socket.setTimeout(timeoutMs, () => finish(true));
    socket.once('connect', () => finish(true));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code !== 'EHOSTUNREACH'));
    socket.connect({ host: target.host, port: target.port });
  });
}

/**
 * Resolves once the target is reachable, so a connection resumes as soon as
 * the person allows Local Network access. Each probe is one TCP handshake
 * attempt; polling slows down while the permission stays off.
 */
export async function waitForLocalNetwork(target: LocalNetworkTarget, signal: AbortSignal,
  probe: (target: LocalNetworkTarget, signal: AbortSignal) => Promise<boolean> = probeLocalNetwork, now: () => number = Date.now): Promise<void> {
  const started = now();
  while (!signal.aborted) {
    await delay(now() - started < 120_000 ? 2000 : 10_000, undefined, { signal });
    if (await probe(target, signal)) return;
  }
  signal.throwIfAborted();
}

async function resolveAll(host: string): Promise<readonly string[]> {
  return (await lookup(host, { all: true })).map(entry => entry.address);
}

function ipv4(address: string): number[] | undefined {
  const bytes = address.split('.').map(Number);
  return bytes.length === 4 && bytes.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255) ? bytes : undefined;
}

function sameSubnet(address: string, local: string, netmask: string): boolean {
  const a = bits(address); const b = bits(local); const mask = bits(netmask);
  if (!a || !b || !mask || a.length !== b.length || a.length !== mask.length) return false;
  // A host route (/32 or /128, as on VPN tunnels) describes no local subnet.
  if (mask.every(byte => byte === 255)) return false;
  return a.every((byte, index) => (byte & mask[index]!) === (b[index]! & mask[index]!));
}

function bits(address: string): number[] | undefined {
  const family = isIP(address.replace(/%.*$/, ''));
  if (family === 4) return ipv4(address);
  if (family !== 6) return undefined;
  const clean = address.toLowerCase().replace(/%.*$/, '');
  const [head = '', tail] = clean.split('::');
  const groups = (part: string) => part ? part.split(':') : [];
  const left = groups(head); const right = tail === undefined ? [] : groups(tail);
  if (left.some(group => group.includes('.')) || right.some(group => group.includes('.'))) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 0 || tail === undefined && missing !== 0) return undefined;
  const words = [...left, ...Array<string>(missing).fill('0'), ...right].map(group => parseInt(group, 16));
  if (words.some(word => !Number.isInteger(word) || word < 0 || word > 0xffff)) return undefined;
  return words.flatMap(word => [word >> 8, word & 0xff]);
}
