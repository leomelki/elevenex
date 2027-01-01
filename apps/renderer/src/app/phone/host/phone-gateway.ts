import { InjectionToken } from '@angular/core';
import type { BackendScope } from '@elevenex/shared';
import { invalidResponse, readJson, type HttpTransport } from '../../backend/http/transport';
import { object, required } from '../../backend/http/workspace-values';
import type { PhoneDocument } from './connect-document';

export { hasMachinePicker } from './connect-document';

export interface PhoneLease {
  readonly machineId: string;
  readonly name: string;
  readonly scope: BackendScope;
}

// Match the wire spelling before URL parsing can fold dot segments or slashes.
// Only query values may contain escapes (for example a file path or cursor).
const apiRoute = /^\/phone\/([\w-]{1,160})\/api\/[\w-]+(?:\/[\w-]+)*(?:\?[^#\\\s\p{Cc}]+)?$/u;
const documentRoute = /^\/phone\/(?:pair|open|device|logout|[\w-]{1,160}\/close)$/;
const connectOrigin = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/;

/** In-memory transports take browser paths. Only the network adapter resolves them, never against a document base. */
export const PHONE_FETCH = new InjectionToken<typeof fetch>('Phone host fetch', {
  providedIn: 'root', factory: () => async (input, init) => {
    if (typeof input !== 'string') throw invalidResponse();
    const origin = location.origin;
    // Connect supplies an absolute launch URL. Require that exact document origin, including its port.
    const path = origin.startsWith('https://') ? input :
      connectOrigin.test(origin) && input.startsWith(origin + '/') ? input.slice(origin.length) : '';
    if (!documentRoute.test(path) && !apiRoute.test(path)) throw invalidResponse();
    return fetch(origin + path, init);
  },
});

export class PhoneRefusal extends Error {
  constructor(readonly status: number, readonly code: string) {
    // In particular, never log or surface an echoed pairing code.
    super('The phone host refused the request.');
  }
}

export function scopeKey(id: unknown): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) throw invalidResponse();
  return id;
}

function readLease(value: unknown): PhoneLease {
  const raw = object(value), scope = object(raw['scope']), environment = object(scope['environment']);
  const kind = environment['kind'], backendSha = scope['backendSha'];
  if (kind !== 'local' && kind !== 'remote') throw invalidResponse();
  if (backendSha !== undefined && (typeof backendSha !== 'string' || !/^[a-f0-9]{40}$/.test(backendSha))) throw invalidResponse();
  return {
    machineId: required(raw['machineId'], 256), name: required(raw['name'], 256),
    scope: {
      id: scopeKey(scope['id']), backendSha,
      environment: kind === 'local' ? { kind } : { kind, hostId: required(environment['hostId'], 256) },
    },
  };
}

async function refusal(response: Response): Promise<PhoneRefusal> {
  try {
    const code = object(await readJson(response, 4096))['code'];
    if (typeof code === 'string' && code.length <= 80) return new PhoneRefusal(response.status, code);
  } catch { /* The status still carries meaning without a JSON error. */ }
  finally { void response.body?.cancel().catch(() => undefined); }
  return new PhoneRefusal(response.status, '');
}

/** One origin, one lease, including both event streams. No desktop credentials. */
export class PhoneGateway {
  constructor(private readonly request: typeof fetch, private readonly launch: PhoneDocument = { kind: 'browser' }) {}

  async open(signal: AbortSignal): Promise<PhoneLease> {
    const response = await this.post('/phone/open', {}, signal);
    try {
      if (response.status !== 200) throw invalidResponse();
      const lease = readLease(await readJson(response, 4096));
      if (this.launch.kind === 'connect') {
        const environment = lease.scope.environment, secret = this.launch.secret;
        if (environment.kind !== 'remote' || [lease.name, lease.machineId, lease.scope.id, environment.hostId]
          .some(value => value.includes(secret) || Array.from(value).some(char => char.charCodeAt(0) < 32))) throw invalidResponse();
        // The machine ID is the escaped key prefix used by PhoneDevice.
        if (encodeURIComponent(lease.machineId).length + 'elevenex.phone.v1..navigation'.length > 1024) throw invalidResponse();
      }
      return lease;
    } finally { void response.body?.cancel().catch(() => undefined); }
  }

  async pair(code: string, name: string, signal: AbortSignal): Promise<void> {
    if (this.launch.kind !== 'browser' || !/^\d{8}$/.test(code) || !name.trim() || name.length > 64) throw invalidResponse();
    await this.post('/phone/pair', { code, name: name.trim() }, signal);
  }

  async logout(signal: AbortSignal): Promise<void> {
    await this.post('/phone/logout', {}, signal);
  }

  async device(signal: AbortSignal, body?: string): Promise<unknown> {
    if (this.launch.kind !== 'connect') throw invalidResponse();
    const response = await this.send('/phone/device', {
      method: body === undefined ? 'GET' : 'POST', signal, body, headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw await refusal(response);
    try {
      if (response.status !== 200) throw invalidResponse();
      return await readJson(response, body === undefined ? 3 * 1024 * 1024 : 4096);
    } finally { void response.body?.cancel().catch(() => undefined); }
  }

  async close(scope: string): Promise<void> {
    await this.post('/phone/' + scopeKey(scope) + '/close', {}, AbortSignal.timeout(8000), true);
  }

  transport(lost: (scope: string, reason: 'unpaired' | 'stale' | 'unavailable') => void): HttpTransport {
    return {
      baseUrl: scope => '/phone/' + scopeKey(scope),
      fetch: async (url, init) => {
        if (typeof url !== 'string') throw invalidResponse();
        const scope = apiRoute.exec(url)?.[1];
        if (!scope) throw invalidResponse();
        let response: Response;
        try {
          response = await this.send(url, init ?? {});
        } catch (error) {
          if (!init?.signal?.aborted) lost(scope, 'unavailable');
          throw error;
        }
        if (response.status === 401) lost(scope, 'unpaired');
        else if (response.status === 409 && (await refusal(response.clone())).code === 'stale-scope') lost(scope, 'stale');
        else if (response.status === 503) {
          // A single optional engine service (for example no-browser) can
          // be unavailable while both the lease and workspace stream are healthy.
          const { code } = await refusal(response.clone());
          if (!code || ['unavailable', 'host-unavailable', 'engine-unavailable', 'temporarily-unavailable'].includes(code)) {
            lost(scope, 'unavailable');
          }
        }
        return response;
      },
    };
  }

  private async post(url: string, body: object, signal: AbortSignal, keepalive = false): Promise<Response> {
    const response = await this.send(url, {
      method: 'POST', signal, body: JSON.stringify(body),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    }, keepalive);
    if (!response.ok) throw await refusal(response);
    if (url !== '/phone/open' && response.status !== 204) {
      void response.body?.cancel().catch(() => undefined);
      throw invalidResponse();
    }
    return response;
  }

  private send(url: string, init: RequestInit, keepalive = false): Promise<Response> {
    const { method = 'GET', body, signal } = init;
    const read = method === 'GET' || method === 'HEAD';
    if (!read && !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw invalidResponse();
    const headers = new Headers({ 'X-Elevenex-Phone': '1' });
    if (this.launch.kind === 'invalid') throw invalidResponse();
    if (this.launch.kind === 'connect') {
      const { origin } = this.launch;
      if (!connectOrigin.test(origin) || new URL(origin).origin !== origin) throw invalidResponse();
      headers.set('X-Elevenex-Document', this.launch.secret);
      url = origin + url;
    }
    const requested = new Headers(init.headers);
    for (const key of ['Accept', 'Last-Event-ID']) {
      const value = requested.get(key);
      if (value) headers.set(key, value);
    }
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return this.request(url, {
      method, body, signal, headers, keepalive, cache: 'no-store',
      credentials: this.launch.kind === 'connect' ? 'omit' : 'same-origin',
      // WebKit can send Origin: null on same-origin mode writes with an empty
      // referrer. Use cors only for writes to the pinned URL so the browser
      // sends its exact Origin without a Referer, even on bodyless DELETE.
      mode: read ? 'same-origin' : 'cors',
      redirect: 'error', referrer: '', referrerPolicy: 'strict-origin',
    });
  }
}
