import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { extname, isAbsolute, join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';

const marker = '__ELEVENEX_PHONE_NONCE__';
const types = new Map([
  ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json'], ['.json', 'application/json'],
  ['.woff2', 'font/woff2'], ['.woff', 'font/woff'], ['.ttf', 'font/ttf'],
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.ico', 'image/x-icon'],
  ['.jpg', 'image/jpeg'], ['.webp', 'image/webp'],
]);

export function secureHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=()');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
}

async function asset(root: string, name: string, limit: number): Promise<string> {
  const file = await realpath(join(root, name));
  const child = relative(root, file);
  if (!child || child.startsWith('..') || isAbsolute(child) || extname(file) !== extname(name)) throw new Error('Invalid asset.');
  const info = await stat(file);
  if (!info.isFile() || info.size > limit) throw new Error('Invalid asset.');
  return file;
}

/** Only the bundled Angular entry point can become an HTML document. */
export async function phoneAssets(directory: string, origin: string) {
  const root = await realpath(directory);
  const index = await readFile(await asset(root, 'index.html', 1024 * 1024), 'utf8');
  if (!/ngcspnonce=["']__ELEVENEX_PHONE_NONCE__["']/i.test(index)) throw new Error('The phone app is missing its nonce.');
  const socket = 'wss://' + new URL(origin).host;
  return async (path: string, res: ServerResponse) => {
    if (!/^\/(?:[\w-][\w.-]*\/)*(?:[\w-][\w.-]*)?$/.test(path) ||
        /^\/(?:api|phone)(?:\/|$)/i.test(path)) return false;
    const ext = extname(path);
    if (!ext || path === '/index.html') {
      const nonce = randomBytes(18).toString('base64');
      res.setHeader('Content-Security-Policy', [
        "default-src 'none'", "script-src 'self'", "base-uri 'self'", "object-src 'none'",
        "frame-ancestors 'none'", "form-action 'none'", "manifest-src 'self'",
        "font-src 'self'", "img-src 'self' data: blob:", "media-src 'self' data: blob:",
        "style-src 'self' 'nonce-" + nonce + "'", "connect-src 'self' " + socket,
      ].join('; '));
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(index.replaceAll(marker, nonce));
      return true;
    }
    const type = types.get(ext);
    if (!type || ext === '.html') return false;
    const limit = 16 * 1024 * 1024;
    const file = await asset(root, path.slice(1), limit).catch(() => undefined);
    if (!file) return false;
    res.setHeader('Content-Type', type);
    if (res.req.method === 'HEAD') res.end();
    else await pipeline(createReadStream(file, { end: limit - 1 }), res);
    return true;
  };
}
