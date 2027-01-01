import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PHONE_FETCH, PhoneGateway, hasMachinePicker } from './phone-gateway';
import { viewerPath } from './phone-engine';

const lease = { machineId: 'desk-8', name: 'Studio', scope: { id: 'tab_2', environment: { kind: 'local' } } };

describe('phone document transport', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('pins Files to the opt-in Connect lease and projects only the selected revision and operation', async () => {
    const origin = 'http://127.0.0.1:53129', secret = 'a'.repeat(64), requestId = crypto.randomUUID();
    const native = { kind: 'connect', origin, secret } as const;
    vi.stubGlobal('location', new URL(origin + '/phone/'));
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ requestId, status: 'pending' }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ requestId, status: 'claimed' }))
      .mockResolvedValueOnce(Response.json({ requestId, status: 'unknown' }));
    vi.stubGlobal('fetch', request);
    const gateway = new PhoneGateway(TestBed.inject(PHONE_FETCH), native);
    const selection = { action: 'report', taskId: 11, artefactId: 'notes', revision: 3, requestId, content: 'never sent' } as const;
    expect(await gateway.files('tab_2', selection)).toBe('pending');
    expect(await gateway.files('tab_2', { action: 'status', requestId })).toBe('claimed');
    expect(await gateway.files('tab_2', { action: 'cancel', requestId })).toBe('unknown');
    const path = origin + '/phone/tab_2/exports';
    expect(request.mock.calls.map(([url]) => url)).toEqual([path, path + '/status', path + '/cancel']);
    for (const [url, init] of request.mock.calls) {
      expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', mode: 'cors', referrer: '' });
      expect(new Headers(init?.headers).get('X-Elevenex-Document')).toBe(secret);
      expect(JSON.parse(String(init?.body))).toEqual(url === path ? { requestId, taskId: 11, artefactId: 'notes', revision: 3 } : { requestId });
    }
    await expect(new PhoneGateway(request).files('tab_2', selection)).rejects.toThrow();
    for (const bad of [{ revision: 0 }, { taskId: -1 }, { requestId: 'x' }, { artefactId: '../notes' }]) {
      await expect(gateway.files('tab_2', { ...selection, ...bad })).rejects.toThrow();
    }
    await expect(gateway.files('../tab', selection)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('never promotes an unbound, oversized or noncanonical Files receipt to success', async () => {
    const origin = 'http://127.0.0.1:53129', secret = 'a'.repeat(64), requestId = crypto.randomUUID();
    const request = vi.fn<typeof fetch>();
    const gateway = new PhoneGateway(request, { kind: 'connect', origin, secret });
    for (const bad of [{ requestId: crypto.randomUUID(), status: 'saved' }, { requestId, status: 'saved', extra: true },
      { requestId, status: 'ok' }, { requestId, status: 'x'.repeat(1100) }]) {
      request.mockResolvedValueOnce(Response.json(bad));
      await expect(gateway.files('tag', { action: 'status', requestId })).rejects.toThrow();
    }
    request.mockResolvedValueOnce(Response.json({ requestId, status: 'saved' }, { status: 202 }));
    await expect(gateway.files('tag', { action: 'report', taskId: 11, artefactId: 'notes', revision: 7, requestId })).rejects.toThrow();
  });

  it('only discovers the native picker for the complete app token', () => {
    expect(hasMachinePicker('Mozilla/5.0 ElevenexPhone/1 Mobile')).toBe(true);
    expect(hasMachinePicker('ElevenexPhone/1')).toBe(true);
    expect(hasMachinePicker('Mozilla/5.0 ElevenexPhone/10')).toBe(false);
    expect(hasMachinePicker('ImposterElevenexPhone/1')).toBe(false);
    expect(hasMachinePicker('Safari')).toBe(false);
  });

  it('confines the bootstrap, JSON and stream requests and drops desktop auth', async () => {
    const origin = 'https://studio.test:7443';
    vi.stubGlobal('location', new URL(origin + '/threads/7/23'));
    const request = vi.fn<typeof fetch>().mockImplementation(async path => {
      if (path === origin + '/phone/open') return Response.json({ ...lease, secret: 'private' });
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', request);
    const gateway = new PhoneGateway(TestBed.inject(PHONE_FETCH));
    const signal = new AbortController().signal;
    await gateway.pair('01234567', 'Pocket', signal);
    expect(await gateway.open(signal)).toEqual(lease);
    const transport = gateway.transport(vi.fn());
    const base = transport.baseUrl('tab_2', 'request');
    expect(base).toBe('/phone/tab_2');
    await transport.fetch(base + '/api/desktop-workspace/events', {
      headers: { Accept: 'text/event-stream', 'Last-Event-ID': 'feed:7', Authorization: 'ignore', 'X-Elevenex-Key': 'private' },
      credentials: 'omit', mode: 'cors', redirect: 'follow', signal,
    });
    await gateway.close('tab_2');
    await gateway.logout(signal);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/phone/pair', '/phone/open', '/phone/tab_2/api/desktop-workspace/events', '/phone/tab_2/close', '/phone/logout',
    ].map(path => origin + path));
    for (const [url, init] of request.mock.calls) {
      expect(url).not.toContain('01234567');
      expect(init).toMatchObject({
        credentials: 'same-origin', mode: String(url).endsWith('/events') ? 'same-origin' : 'cors',
        cache: 'no-store', redirect: 'error',
        referrer: '', referrerPolicy: 'strict-origin',
      });
      const headers = new Headers(init?.headers);
      expect(headers.get('X-Elevenex-Phone')).toBe('1');
      expect(headers.has('X-Elevenex-Document')).toBe(false);
      expect(headers.has('Authorization') || headers.has('X-Elevenex-Key')).toBe(false);
      if (init?.body) expect(headers.get('Content-Type')).toBe('application/json');
      else {
        expect(headers.get('Accept')).toBe('text/event-stream');
        expect(headers.get('Last-Event-ID')).toBe('feed:7');
      }
    }
    expect(request.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ code: '01234567', name: 'Pocket' }));
    expect(request.mock.calls[3]?.[1]?.keepalive).toBe(true);
    await expect(transport.fetch('https://elsewhere.test/phone/tab_2/api/info')).rejects.toThrow();
    await expect(transport.fetch(base + '/api/../../logout')).rejects.toThrow();
    expect(() => transport.baseUrl('../logout', '')).toThrow();
    expect(request).toHaveBeenCalledTimes(5);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('leaves Origin to the browser and omits the page URL on %s', async method => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const transport = new PhoneGateway(request).transport(vi.fn());
    const path = '/phone/tab_2/api/desktop-workspace/tasks/7';
    await transport.fetch(path, {
      method, body: method === 'DELETE' ? undefined : '{}', mode: 'no-cors', credentials: 'include',
      redirect: 'follow', cache: 'force-cache', keepalive: true,
      referrer: location.origin + '/threads/7/23', referrerPolicy: 'no-referrer',
      headers: { Origin: 'null', Referer: 'private', 'X-Elevenex-Phone': '0', 'X-Elevenex-Document': 'bad' },
    });
    const sent = new Request(new URL(path, location.origin), request.mock.calls[0]?.[1]);
    expect(sent).toMatchObject({
      method, mode: 'cors', credentials: 'same-origin', redirect: 'error', cache: 'no-store', keepalive: false,
      referrer: '', referrerPolicy: 'strict-origin',
    });
    expect(sent.headers.has('Origin') || sent.headers.has('Referer')).toBe(false);
    expect(sent.headers.has('X-Elevenex-Document')).toBe(false);
    expect(sent.headers.get('X-Elevenex-Phone')).toBe('1');
    expect(sent.headers.has('Content-Type')).toBe(method !== 'DELETE');
  });

  it('refuses ambiguous destinations before sending a write with either credential policy', async () => {
    const request = vi.fn<typeof fetch>();
    const path = '/phone/tab/api/info';
    const connect = { kind: 'connect', origin: 'http://127.0.0.1:53129', secret: 'a'.repeat(64) } as const;
    for (const gateway of [new PhoneGateway(request), new PhoneGateway(request, connect)]) {
      const lost = vi.fn();
      const api = gateway.transport(lost);
      for (const input of [
        new URL(path, connect.origin), new Request(connect.origin + path), connect.origin + path,
        'https://elsewhere.test' + path, '//elsewhere.test' + path, '/\\elsewhere.test' + path,
        'https:elsewhere.test' + path, 'data:text/plain,' + path, 'blob:' + connect.origin + path,
        '/phone/pair', '/phone/open', '/phone/device', '/phone/tab/close', '/phone/logout',
        '/phone/tab/api/', '/phone/tab/api//elsewhere.test', '/phone/tab/api/a/../b', path + '/.',
        path + '\\..\\logout', path + '/%2E.', path + '/%2f', path + '/%5C', path + '/%252e%252e',
        path + '#private', path + '?x=#', path + '\t', path + '\n/other', path + '?x=bad\\path',
      ]) {
        await expect(api.fetch(input, { method: 'POST', body: '{}' })).rejects.toThrow();
      }
      expect(lost).not.toHaveBeenCalled();
      await expect(gateway.close('../logout')).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('renews only an expired lease, preserving the original engine conflict reply', async () => {
    const lost = vi.fn();
    const gateway = new PhoneGateway(async path => Response.json({
      code: String(path).endsWith('expired') ? 'stale-scope' : 'file-changed', message: 'Conflict',
    }, { status: 409 }));
    const transport = gateway.transport(lost);
    const conflict = await transport.fetch('/phone/first/api/conflict');
    expect(await conflict.json()).toMatchObject({ code: 'file-changed' });
    expect(lost).not.toHaveBeenCalled();
    await transport.fetch('/phone/first/api/expired');
    expect(lost).toHaveBeenCalledExactlyOnceWith('first', 'stale');
  });

  it('rejects invalid documents, oversized responses and pairing errors that echo the input', async () => {
    const controller = new AbortController();
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...lease, scope: { id: '../path', environment: { kind: 'local' } } }))
      .mockResolvedValueOnce(Response.json({ ...lease, padding: 'x'.repeat(4100) }))
      .mockResolvedValueOnce(Response.json({ message: '98765432', code: 'invalid' }, { status: 400 }));
    const gateway = new PhoneGateway(request);
    await expect(gateway.open(controller.signal)).rejects.toThrow();
    await expect(gateway.open(controller.signal)).rejects.toThrow();
    await expect(gateway.pair('98765432', 'Test', controller.signal)).rejects.toThrow('The phone host refused the request.');
    await expect(gateway.pair('123', 'Test', controller.signal)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('keeps the active lease on a tool-specific 503 and reports an unavailable machine', async () => {
    const lost = vi.fn();
    const gateway = new PhoneGateway(async path => Response.json({
      code: String(path).endsWith('/initial') ? 'no-browser' : 'unavailable', message: 'Unavailable',
    }, { status: 503 }));
    const transport = gateway.transport(lost);
    const result = await transport.fetch('/phone/a/api/desktop-browser/runtime/tasks/1/initial');
    expect(await result.json()).toMatchObject({ code: 'no-browser' });
    expect(lost).not.toHaveBeenCalled();
    await transport.fetch('/phone/a/api/desktop-workspace/projects');
    expect(lost).toHaveBeenCalledExactlyOnceWith('a', 'unavailable');
  });

  it('forms viewer paths only for one exact valid resource', () => {
    const runId = crypto.randomUUID();
    expect(viewerPath(17, { kind: 'app', runId })).toBe('/api/desktop-workspace/tasks/17/apps/' + runId + '/view');
    expect(viewerPath(18, { kind: 'terminal', terminalId: 2 })).toBe('/api/desktop-workspace/tasks/18/terminals/2/view');
    expect(viewerPath(18, { kind: 'terminal', terminalId: 2, generation: runId, after: 711 }))
      .toBe('/api/desktop-workspace/tasks/18/terminals/2/view?after=711&generation=' + runId);
    expect(() => viewerPath(18, { kind: 'terminal', terminalId: 2, generation: '?after=2' })).toThrow();
    expect(() => viewerPath(18, { kind: 'terminal', terminalId: 2, after: -1 })).toThrow();
    expect(viewerPath(19, { kind: 'browser' })).toBe('/api/desktop-browser/runtime/tasks/19/stream');
    expect(() => viewerPath(19, { kind: 'app', runId: '../../terminal' })).toThrow();
    expect(() => viewerPath(-1, { kind: 'browser' })).toThrow();
  });
});
