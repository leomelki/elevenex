import { request as httpsRequest } from 'node:https';
import { BrowserDestinations } from '../remote/browser-destination';

// Public artefact reads use their own connection, never Chromium's profile
// cookies, system credentials or an unrestricted desktop network request.
export function isPublicArtefactUrl(url: URL): boolean {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    !url.hostname.endsWith('.invalid') && !url.hostname.endsWith('.localhost');
}

const responseLimit = 16 * 1024 * 1024;
const requestHeaders = ['accept', 'accept-language', 'access-control-request-headers', 'access-control-request-method', 'origin', 'range'];
const allowedMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

export class PublicArtefactResources {
  private readonly destinations = new BrowserDestinations();
  private readonly lifetime = new AbortController();
  private readonly admissions = new Map<string, number[]>();
  private pending = 0;
  private active = 0;

  /** Only a request admitted by the frame router may reach the public transport. */
  admit(method: string, url: URL): boolean {
    const now = Date.now();
    for (const [key, expires] of this.admissions) {
      const live = expires.filter(expiry => expiry > now);
      this.pending -= expires.length - live.length;
      if (live.length) this.admissions.set(key, live);
      else this.admissions.delete(key);
    }
    if (this.pending >= 128) return false;
    const key = `${method} ${url.href}`;
    const expires = this.admissions.get(key) ?? [];
    expires.push(now + 5_000);
    this.admissions.set(key, expires);
    this.pending++;
    return true;
  }

  private takeAdmission(method: string, url: URL): boolean {
    const key = `${method} ${url.href}`;
    const expires = this.admissions.get(key);
    const expiry = expires?.shift();
    if (expiry === undefined) return false;
    this.pending--;
    if (!expires?.length) this.admissions.delete(key);
    return expiry > Date.now();
  }

  async read(request: Request, url: URL): Promise<Response> {
    if (!isPublicArtefactUrl(url) || !allowedMethods.has(request.method) || !this.takeAdmission(request.method, url)) return new Response(null, { status: 403 });
    if (this.active >= 12) return new Response(null, { status: 429 });
    this.active++;
    const signal = AbortSignal.any([this.lifetime.signal, request.signal, AbortSignal.timeout(15_000)]);
    try {
      const { host, addresses } = await this.destinations.resolve(url.hostname.replace(/^\[|\]$/g, ''), 443);
      signal.throwIfAborted();
      const headers = Object.fromEntries(requestHeaders.flatMap(key => {
        const value = request.headers.get(key);
        return value && value.length <= 2048 ? [[key, value]] : [];
      }));
      const pinned = addresses?.[0];
      return await new Promise<Response>((resolve, reject) => {
        const connection = httpsRequest(url, {
          method: request.method, headers, signal, agent: false, family: pinned?.family ?? 4,
          // Preserve the URL hostname for TLS verification and pin the socket's DNS answer.
          lookup: (_hostname, _options, callback) => callback(null, pinned?.address ?? host, pinned?.family ?? 4),
        }, upstream => {
          const chunks: Buffer[] = [];
          let size = 0;
          upstream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > responseLimit) upstream.destroy(new Error('Artefact resource exceeds its response limit'));
            else chunks.push(chunk);
          });
          upstream.once('error', reject);
          upstream.once('end', () => {
            const headers = new Headers();
            for (const [key, value] of Object.entries(upstream.headers)) {
              if (value === undefined || ['set-cookie', 'set-cookie2', 'connection', 'transfer-encoding', 'keep-alive', 'alt-svc'].includes(key)) continue;
              headers.set(key, Array.isArray(value) ? value.join(', ') : value);
            }
            headers.set('cache-control', 'no-store');
            headers.set('x-dns-prefetch-control', 'off');
            headers.append('content-security-policy', "worker-src 'none'; object-src 'none'; form-action 'none'");
            const status = upstream.statusCode ?? 502;
            const body = request.method === 'HEAD' || [204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
            try { resolve(new Response(body, { status, headers })); }
            catch (error) { reject(error); }
          });
        });
        connection.once('error', reject);
        connection.end();
      });
    } catch {
      return new Response(null, { status: 502 });
    } finally {
      this.active--;
    }
  }

  close(): void {
    this.lifetime.abort();
    this.destinations.close();
    this.admissions.clear();
    this.pending = 0;
  }
}
