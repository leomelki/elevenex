import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

/** The engine names every request that is not an agent's by this header. */
export const ENGINE_KEY_HEADER = 'X-Elevenex-Key';
/** So long it may be silent. While it takes over the data of an earlier version
 * it says every few seconds that it is still at it. */
const START = 30_000;
/** The engine gives agents and terminals five seconds to save and end. */
const CLOSE = 8_000;
const LINE = 4096;

export interface RunningEngine {
  readonly url: string;
  readonly version: string;
  /** Proves that a request comes from this app. Never leaves the main process. */
  readonly key: string;
  readonly exited: Promise<void>;
  /** Resolves once the process is gone. */
  stop(): Promise<void>;
}

interface Ready { readonly port: number; readonly version: string }

function ready(line: string): Ready {
  const value: unknown = JSON.parse(line);
  if (!value || typeof value !== 'object' ||
      !('port' in value) || !Number.isInteger(value.port) || Number(value.port) < 1 || Number(value.port) > 65535 ||
      !('version' in value) || typeof value.version !== 'string' || !/^[a-f0-9]{40}$/.test(value.version))
    throw new Error('The engine answered in an unknown way.');
  return { port: Number(value.port), version: value.version };
}

/** Electron's and Node's own switches would change how the user's tools behave. */
function environment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => name === 'ELEVENEX_LOG' ||
    !/^(?:ELEVENEX_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$)/i.test(name)));
}

/** What a person should read: the engine's own words if it had any. */
function explanation(diagnostics: string): string {
  const said = /^Elevenex engine failed to start: ([^\n]+)/m.exec(diagnostics)?.[1]?.trim();
  if (said) return said;
  const tail = diagnostics.trim().slice(-2048);
  return 'The Elevenex engine stopped while it was starting.' + (tail ? '\n\n' + tail : '');
}

/**
 * Starts the engine and owns it. Its standard input is the lease: the first
 * line says what to do, and the end of it, also when this app crashes, tells
 * the engine to stop. The key goes there because arguments and environment of
 * a process can be read by every program of the same user, agents included.
 */
export async function startEngine([executable, ...args]: readonly [string, ...string[]], data: string, signal: AbortSignal, patience = START): Promise<RunningEngine> {
  await mkdir(data, { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  const key = randomBytes(32).toString('hex');
  const child = spawn(executable, args, { cwd: data, env: environment(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    diagnostics = (diagnostics + stripVTControlCharacters(text)).slice(-8192);
  });
  // Not `close`: programs that outlive the engine may still hold its pipes.
  const exited = new Promise<void>(resolve => {
    child.once('error', error => { diagnostics += error.message; resolve(); });
    child.once('exit', () => resolve());
  });
  // Writing to an engine that has just ended is not a fault of this app.
  child.stdin.on('error', () => undefined);

  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    child.stdin.end();
    const late = new AbortController();
    const forced = delay(CLOSE, true, { signal: late.signal }).catch(() => false);
    if (await Promise.race([exited.then(() => false), forced])) child.kill('SIGKILL');
    late.abort();
    await exited;
  })();

  const announced = new Promise<string>((resolve, reject) => {
    let line = '';
    child.stdout.setEncoding('utf8').on('data', function read(text: string) {
      line += text;
      const end = line.indexOf('\n');
      if (end < 0 && line.length <= LINE) return;
      child.stdout.off('data', read).resume();
      if (end < 0) reject(new Error('The engine answered in an unknown way.'));
      else resolve(line.slice(0, end));
    });
  });
  const ended = exited.then(async () => {
    // The last words may still be on their way.
    if (!child.stderr.readableEnded) await Promise.race([new Promise(resolve => child.stderr.once('close', resolve)), delay(500)]);
    throw new Error(explanation(diagnostics));
  });
  let giveUp: () => void = () => undefined, silence: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    giveUp = () => reject(new Error('The Elevenex engine did not start in time.'));
  });
  const heard = () => { clearTimeout(silence); silence = setTimeout(giveUp, patience); };
  heard();
  child.stderr.on('data', heard);
  signal.addEventListener('abort', giveUp);
  for (const outcome of [announced, ended, late]) outcome.catch(() => undefined);
  child.stdin.write(JSON.stringify({ data, key, listen: { port: 0 }, node: process.execPath }) + '\n');
  try {
    const { port, version } = ready(await Promise.race([announced, ended, late]));
    signal.throwIfAborted();
    return { url: `http://127.0.0.1:${port}`, version, key, exited, stop };
  } catch (error) {
    await stop();
    signal.throwIfAborted();
    throw error;
  } finally {
    child.stderr.off('data', heard);
    signal.removeEventListener('abort', giveUp);
    clearTimeout(silence);
  }
}
