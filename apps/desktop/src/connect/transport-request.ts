import { needsDesktopViewerAccess } from '../remote/desktop-viewer-routes';

// The engine also multiplexes unrelated development services and OAuth
// callbacks. Those must never receive the desktop's private capability.
function needsLocalAccess(line: string): boolean {
  if (needsDesktopViewerAccess(line)) return true;
  // Only hosts that can authenticate session creation should advertise it.
  if (/^(?:GET \/api\/info|(?:POST|DELETE) \/api\/desktop-client\/sessions) HTTP\/1\.[01]$/.test(line)) return true;
  const target = /^(?:GET|POST) (\/api\/[a-zA-Z0-9/-]+)(?:\?[!-~]*)? HTTP\/1\.[01]$/.exec(line)?.[1];
  if (!target) return false;
  return /^\/api\/code-workspaces\/[1-9]\d*(?:\/[a-z-]+)?$/.test(target) ||
    /^\/api\/desktop-workspace\/tasks\/[1-9]\d*\/artefacts(?:\/[a-z0-9-]{1,64}(?:\/versions)?)?$/.test(target) ||
    /^\/api\/desktop-browser\/runtime\/tasks\/[1-9]\d*\/[a-z]+$/.test(target);
}

/**
 * One request per backend channel, followed by its body or upgraded stream.
 * The key is inserted only on the host's final loopback hop. Neither the
 * viewer nor its local loopback listener receives the host's credential.
 */
export function desktopRequest(access: string): (chunk: Buffer) => Buffer {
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
    if (!needsLocalAccess(bytes.subarray(0, end).toString('latin1'))) return bytes;
    return Buffer.concat([bytes.subarray(0, end), Buffer.from('\r\nX-Elevenex-Code-Access: ' + access), bytes.subarray(end)]);
  };
}
