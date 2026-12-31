import { describe, expect, it, vi } from 'vitest';
import { PhoneGateway, hasMachinePicker } from './phone-gateway';
import { viewerPath } from './phone-engine';

const lease = { machineId: 'desk-8', name: 'Studio', scope: { id: 'tab_2', environment: { kind: 'local' } } };

describe('phone document transport', () => {
  it('only discovers the native picker for the complete app token', () => {
    expect(hasMachinePicker('Mozilla/5.0 ElevenexPhone/1 Mobile')).toBe(true);
    expect(hasMachinePicker('ElevenexPhone/1')).toBe(true);
    expect(hasMachinePicker('Mozilla/5.0 ElevenexPhone/10')).toBe(false);
    expect(hasMachinePicker('ImposterElevenexPhone/1')).toBe(false);
    expect(hasMachinePicker('Safari')).toBe(false);
  });

  it('confines the bootstrap, JSON and stream requests and drops desktop auth', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async path => {
      if (path === '/phone/open') return Response.json({ ...lease, secret: 'private' });
      return new Response(null, { status: 204 });
    });
    const gateway = new PhoneGateway(request);
    const signal = new AbortController().signal;
    await gateway.pair('01234567', 'Pocket', signal);
    expect(await gateway.open(signal)).toEqual(lease);
    const transport = gateway.transport(vi.fn());
    const base = transport.baseUrl('tab_2', 'request');
    expect(base).toBe('/phone/tab_2');
    await transport.fetch(base + '/api/desktop-workspace/events', {
      headers: { Accept: 'text/event-stream', 'Last-Event-ID': 'feed:7', Authorization: 'ignore', 'X-Elevenex-Key': 'private' },
      credentials: 'omit', signal,
    });
    await gateway.close('tab_2');
    await gateway.logout(signal);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/phone/pair', '/phone/open', '/phone/tab_2/api/desktop-workspace/events', '/phone/tab_2/close', '/phone/logout',
    ]);
    for (const [url, init] of request.mock.calls) {
      expect(url).not.toContain('01234567');
      expect(init).toMatchObject({
        credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
        referrer: '', referrerPolicy: 'strict-origin',
      });
      const headers = new Headers(init?.headers);
      expect(headers.get('X-Elevenex-Phone')).toBe('1');
      expect(headers.has('Authorization') || headers.has('X-Elevenex-Key')).toBe(false);
      if (init?.body) expect(headers.get('Content-Type')).toBe('application/json');
      else expect(headers.get('Last-Event-ID')).toBe('feed:7');
    }
    expect(request.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ code: '01234567', name: 'Pocket' }));
    expect(request.mock.calls[3]?.[1]?.keepalive).toBe(true);
    await expect(transport.fetch('https://elsewhere.test/phone/tab_2/api/info')).rejects.toThrow();
    await expect(transport.fetch(base + '/api/../../logout')).rejects.toThrow();
    expect(() => transport.baseUrl('../logout', '')).toThrow();
    expect(request).toHaveBeenCalledTimes(5);
  });

  it.each(['POST', 'PATCH', 'DELETE'])('leaves Origin to the browser and omits the page URL on %s', async method => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const transport = new PhoneGateway(request).transport(vi.fn());
    const path = '/phone/tab_2/api/desktop-workspace/tasks/7';
    await transport.fetch(path, {
      method, body: method === 'DELETE' ? undefined : '{}', mode: 'cors', credentials: 'include',
      referrer: location.origin + '/threads/7/23', referrerPolicy: 'no-referrer',
      headers: { Origin: 'null', Referer: 'private', 'X-Elevenex-Phone': '0' },
    });
    const sent = new Request(new URL(path, location.origin), request.mock.calls[0]?.[1]);
    expect(sent).toMatchObject({
      method, mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      referrer: '', referrerPolicy: 'strict-origin',
    });
    expect(sent.headers.has('Origin') || sent.headers.has('Referer')).toBe(false);
    expect(sent.headers.get('X-Elevenex-Phone')).toBe('1');
    expect(sent.headers.has('Content-Type')).toBe(method !== 'DELETE');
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
