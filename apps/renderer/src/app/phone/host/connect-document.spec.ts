import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensurePhoneUuid, PHONE_DOCUMENT, takePhoneDocument } from './connect-document';
import { PhoneConnection } from './phone-connection';
import { PhoneGateway, PHONE_FETCH } from './phone-gateway';

const agent = 'WebView ElevenexPhone/1 ElevenexConnect/1 Mobile';
const origin = 'http://127.0.0.1:53129';
const secret = 'a0'.repeat(32);
const launch = { kind: 'connect', origin, secret } as const;
const url = origin + '/phone/';
const signal = new AbortController().signal;
const empty = () => Response.json({ revision: 0, values: {} });
const lease = (id: string, hostId = 'mac') => Response.json({
  machineId: 'desk', name: 'Studio', scope: { id, environment: { kind: 'remote', hostId } },
});
const done = () => new Response(null, { status: 204 });

function connect(request: typeof fetch) {
  TestBed.configureTestingModule({ providers: [PhoneConnection,
    { provide: PHONE_DOCUMENT, useValue: launch }, { provide: PHONE_FETCH, useValue: request }] });
  return TestBed.inject(PhoneConnection);
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.unstubAllGlobals();
});

describe('Connect document boundary', () => {
  function consume(href = url, ua = agent, values = [secret]) {
    const markers = values.map(value => {
      const marker = document.createElement('meta');
      marker.name = 'elevenex-connect';
      marker.content = value;
      document.head.append(marker);
      return marker;
    });
    const result = takePhoneDocument(document, href, ua);
    for (const marker of markers) {
      expect(marker.isConnected).toBe(false);
      expect(marker.content).toBe('');
    }
    return result;
  }

  it('requires a single exact launch and strips markers even on rejection', () => {
    expect(consume()).toEqual(launch);
    for (const href of [url + '?', url + '#x', origin + '/', origin + '/phone', 'http://127.0.0.1/phone/',
      'http://localhost:53129/phone/', 'https://127.0.0.1:53129/phone/', 'http://127.0.0.1:0/phone/',
      'http://127.0.0.1:53129@evil.test/phone/', 'http://user@127.0.0.1:53129/phone/']) {
      expect(consume(href).kind).toBe('invalid');
    }
    for (const ua of ['', 'ElevenexConnect/1', agent.replace('Phone/1', 'Phone/10'), agent.replace('Connect/1', 'Connect/10')]) {
      expect(consume(url, ua).kind).toBe('invalid');
    }
    for (const values of [[], [secret, secret], [secret.toUpperCase()], [secret.slice(1)], [secret + ' ']]) {
      expect(consume(url, agent, values).kind).toBe('invalid');
    }
    expect(consume('https://studio.test/', 'ElevenexPhone/1', []).kind).toBe('browser');
    expect(consume(url, '', []).kind).toBe('invalid');
  });

  it('can generate UUIDs with only WebView random bytes', () => {
    const random = Object.create(crypto);
    Object.defineProperties(random, {
      randomUUID: { value: undefined, configurable: true }, getRandomValues: { value: crypto.getRandomValues.bind(crypto) },
    });
    expect(ensurePhoneUuid(random)).toBe(true);
    expect(random.randomUUID()).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(random.randomUUID()).not.toBe(random.randomUUID());
  });

  it('confines every request, including SSE and close, and refuses cookie or pairing fallback', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(empty()).mockResolvedValueOnce(lease('tab'))
      .mockResolvedValueOnce(Response.json({ revision: 1 }))
      .mockImplementation(async () => done());
    vi.stubGlobal('location', new URL(url));
    vi.stubGlobal('fetch', request);
    const gateway = new PhoneGateway(TestBed.inject(PHONE_FETCH), launch);
    await gateway.device(signal);
    await gateway.open(signal);
    const snapshot = JSON.stringify({ revision: 0, values: { draft: 'writing' } });
    await gateway.device(signal, snapshot);
    const api = gateway.transport(vi.fn());
    await api.fetch('/phone/tab/api/events', { headers: {
      Accept: 'text/event-stream', 'Last-Event-ID': 'cursor', 'X-Elevenex-Launch': 'bad',
      'X-Elevenex-Document': 'bad', Authorization: 'bad',
    }, credentials: 'include', mode: 'cors', redirect: 'follow' });
    const route = 'tab/api/desktop-workspace/tasks/7';
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await api.fetch('/phone/' + route, {
        method, body: method === 'DELETE' ? undefined : '{}', credentials: 'include', mode: 'same-origin',
        redirect: 'follow', referrerPolicy: 'unsafe-url', referrer: url, keepalive: true,
        headers: { Cookie: 'bad', Origin: 'null', Referer: 'bad', 'X-Elevenex-Document': 'bad' },
      });
    }
    await gateway.close('tab');
    await gateway.logout(signal);
    expect(request.mock.calls.map(([path, init]) => [path, init?.method])).toEqual([
      [url + 'device', 'GET'], [url + 'open', 'POST'], [url + 'device', 'POST'], [url + 'tab/api/events', 'GET'],
      [url + route, 'POST'], [url + route, 'PUT'], [url + route, 'PATCH'], [url + route, 'DELETE'],
      [url + 'tab/close', 'POST'], [url + 'logout', 'POST'],
    ]);
    for (const [path, init] of request.mock.calls) {
      expect(String(path) + init?.body).not.toContain(secret);
      expect(init).toMatchObject({
        mode: init?.method === 'GET' ? 'same-origin' : 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store',
        referrer: '', referrerPolicy: 'strict-origin', keepalive: path === url + 'tab/close',
      });
      const headers = new Headers(init?.headers);
      expect(headers.get('X-Elevenex-Document')).toBe(secret);
      expect(headers.get('X-Elevenex-Phone')).toBe('1');
      for (const key of ['Authorization', 'X-Elevenex-Launch', 'Origin', 'Referer', 'Cookie']) expect(headers.has(key)).toBe(false);
      if (init?.body) expect(headers.get('Content-Type')).toBe('application/json');
    }
    expect(request.mock.calls[2]![1]?.body).toBe(snapshot);
    expect(new Headers(request.mock.calls[3]![1]?.headers).get('Last-Event-ID')).toBe('cursor');
    await expect(gateway.pair('01234567', 'Pocket', signal)).rejects.toThrow();
    await expect(new PhoneGateway(request).device(signal)).rejects.toThrow();
    await expect(new PhoneGateway(request, { kind: 'invalid' }).open(signal)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(10);
  });

  it('never sends proof or falls back to pairing on a mismatched or ambiguous origin', async () => {
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal('location', new URL(url));
    vi.stubGlobal('fetch', request);
    const network = TestBed.inject(PHONE_FETCH);
    for (const other of ['http://127.0.0.1:53128', 'http://localhost:53129', 'https://127.0.0.1:53129',
      origin + '@elsewhere.test', origin + '/other', origin + '#', origin + '?', origin + '\\', 'null']) {
      const gateway = new PhoneGateway(network, { ...launch, origin: other });
      await expect(gateway.open(signal)).rejects.toThrow();
    }
    await expect(new PhoneGateway(network).pair('01234567', 'Phone', signal)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('loads device state before opening, recovers explicitly, and never replays a stale write', async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('Lost'))
      .mockResolvedValueOnce(empty()).mockResolvedValueOnce(lease('one'))
      .mockResolvedValueOnce(Response.json({ code: 'stale-scope' }, { status: 409 }))
      .mockResolvedValueOnce(lease('two')).mockResolvedValueOnce(done());
    const connection = connect(request);
    await vi.waitFor(() => expect(connection.phase()).toBe('offline'));
    expect(request).toHaveBeenCalledTimes(1);
    await connection.open();
    await connection.api.workspaceRenameTask('one', { taskId: 7, name: 'Renamed' });
    await vi.waitFor(() => expect(connection.state().scope?.id).toBe('two'));
    expect(await connection.logout()).toBe(true);
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    expect(connection.phase()).toBe('ended');
    expect(request.mock.calls.map(([path]) => String(path).slice(url.length))).toEqual([
      'device', 'device', 'open', 'one/api/desktop-workspace/tasks/7', 'open', 'logout',
    ]);
    for (const [, init] of request.mock.calls.slice(2)) {
      expect(init).toMatchObject({ mode: 'cors', credentials: 'omit', redirect: 'error', referrer: '' });
      expect(new Headers(init?.headers).get('X-Elevenex-Document')).toBe(secret);
    }
  });

  it('refuses local leases, missing remote identities and reflected credentials', async () => {
    const request = vi.fn<typeof fetch>();
    const gateway = new PhoneGateway(request, launch);
    for (const environment of [{ kind: 'local' }, { kind: 'remote' }, { kind: 'remote', hostId: secret }]) {
      request.mockResolvedValueOnce(Response.json({ machineId: 'desk', name: 'Studio', scope: { id: 'tab', environment } }));
      await expect(gateway.open(signal)).rejects.toThrow();
    }
  });

  it('does not open a stale document after a late device read', async () => {
    let release!: (value: Response) => void;
    const request = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce(empty()).mockResolvedValueOnce(lease('new')).mockResolvedValueOnce(done());
    const connection = connect(request);
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    await vi.waitFor(() => expect(connection.online()).toBe(true));
    release(Response.json({ revision: 1, values: { drafts: 'stale' } }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(connection.device?.getItem('drafts')).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403])('retires a denied document on %i without pairing or leaking the response', async status => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(empty()).mockResolvedValueOnce(Response.json({ code: secret }, { status }));
    const connection = connect(request);
    await vi.waitFor(() => expect(connection.phase()).toBe('ended'));
    await connection.open();
    await connection.pair('12345678', 'My phone');
    expect(connection.message()).not.toContain(secret);
    expect(connection.origin).toBe('');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('rejects a host change across scope renewal', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(empty()).mockResolvedValueOnce(lease('one'))
      .mockResolvedValueOnce(done()).mockResolvedValueOnce(lease('two', 'elsewhere')).mockResolvedValueOnce(done());
    const connection = connect(request);
    await vi.waitFor(() => expect(connection.online()).toBe(true));
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    await vi.waitFor(() => expect(connection.phase()).toBe('ended'));
    expect(connection.machine()).toBeNull();
    expect(request).toHaveBeenLastCalledWith(url + 'two/close', expect.anything());
  });

  it('requires the single echoed subprotocol and closes live viewers on scope loss', async () => {
    const made: Socket[] = [];
    class Socket extends EventTarget {
      protocol = '';
      close = vi.fn();
      constructor(readonly url: string, readonly offered: string) { super(); made.push(this); }
    }
    vi.stubGlobal('WebSocket', Socket);
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(empty()).mockResolvedValueOnce(lease('tab')).mockResolvedValueOnce(done());
    const connection = connect(request);
    await vi.waitFor(() => expect(connection.online()).toBe(true));
    const viewer = () => connection.engine.viewer({ scopeId: 'tab', taskId: 2 }, { kind: 'browser' }, signal);
    viewer();
    viewer();
    const bad = made[0]!, good = made[1]!;
    expect(bad.url).toBe('ws://127.0.0.1:53129/phone/tab/api/desktop-browser/runtime/tasks/2/stream');
    expect(bad.offered).toBe('elevenex.' + secret);
    good.protocol = good.offered;
    const frame = vi.fn();
    bad.addEventListener('message', frame);
    good.addEventListener('message', frame);
    bad.dispatchEvent(new Event('open'));
    good.dispatchEvent(new Event('open'));
    bad.dispatchEvent(new Event('message'));
    good.dispatchEvent(new Event('message'));
    expect(frame).toHaveBeenCalledOnce();
    expect(bad.close).toHaveBeenCalledOnce();
    expect(good.close).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('pagehide'));
    expect(good.close).toHaveBeenCalledOnce();
    expect(viewer).toThrow();
  });
});
