import { ENGINE_KEY_HEADER } from '../backend/engine';

/** Windows bring credentials of their own. Everything else is what the main
 * process of a device asks for, which its owner has let in. */
function needsKey(line: string): boolean {
  return /^(?:GET|POST|PATCH|DELETE) \/(?!api\/client\/)[!-~]* HTTP\/1\.[01]$/.test(line);
}

/**
 * One request per backend channel, followed by its body or upgraded stream.
 * The key is inserted only on the host's final loopback hop. Neither the
 * viewer nor its local loopback listener receives the host's credential.
 */
export function desktopRequest(key: string): (chunk: Buffer) => Buffer {
  let first = true;
  let prefix = Buffer.alloc(0);
  return chunk => {
    if (!first) return chunk;
    const bytes = prefix.length ? Buffer.concat([prefix, chunk]) : chunk;
    const end = bytes.indexOf('\r\n');
    if (end > 16_384 || (end < 0 && bytes.length > 16_384)) throw new Error('Invalid desktop request');
    if (end < 0) { prefix = Buffer.from(bytes); return Buffer.alloc(0); }
    prefix = Buffer.alloc(0);
    first = false;
    if (!needsKey(bytes.subarray(0, end).toString('latin1'))) return bytes;
    return Buffer.concat([bytes.subarray(0, end), Buffer.from(`\r\n${ENGINE_KEY_HEADER}: ${key}`), bytes.subarray(end)]);
  };
}
