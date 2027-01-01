import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PHONE_DOCUMENT, type PhoneDocument } from './connect-document';
import { PhoneConnection } from './phone-connection';
import { PHONE_FETCH } from './phone-gateway';

const lease = (id: string) => Response.json({ machineId: 'desk', name: 'Computer', scope: { id, environment: { kind: 'local' } } });
const refusal = (status: number, code: string) => Response.json({ code, message: 'Refused' }, { status });
const done = () => new Response(null, { status: 204 });
const native = { kind: 'connect', origin: 'http://127.0.0.1:53129', secret: 'ab'.repeat(32) } as const;
const remote = (id: string) => Response.json({
  machineId: 'desk', name: 'Computer', scope: { id, environment: { kind: 'remote', hostId: 'studio' } },
});
const filesLease = () => Response.json({
  machineId: 'desk', name: 'Computer', phoneExports: 1, scope: { id: 'one', environment: { kind: 'remote', hostId: 'studio' } },
});
const snapshot = () => Response.json({ revision: 0, values: {} });
const connect = (request: typeof fetch, launch: PhoneDocument = { kind: 'browser' }) => {
  TestBed.configureTestingModule({ providers: [PhoneConnection,
    { provide: PHONE_DOCUMENT, useValue: launch }, { provide: PHONE_FETCH, useValue: request }] });
  return TestBed.inject(PhoneConnection);
};
const ready = (connection: PhoneConnection, id: string) => vi.waitFor(() => expect(connection.state().scope?.id).toBe(id));

function suspendFor(ms: number): void {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  vi.advanceTimersByTime(ms);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  hidden.mockRestore();
}

describe('phone document lease ownership', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('keeps the original scope through native review and picker and never retries on renewal', async () => {
    const requestId = crypto.randomUUID();
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(filesLease())
      .mockResolvedValueOnce(refusal(409, 'stale-scope')).mockResolvedValueOnce(remote('two'));
    const connection = connect(request, native);
    await ready(connection, 'one');
    expect(connection.canSave()).toBe(true);
    vi.useFakeTimers();
    const release = connection.filesPicker('one');
    suspendFor(75_000);
    suspendFor(75_000);
    expect(connection.state().scope?.id).toBe('one');
    release();
    vi.useRealTimers();
    await expect(connection.files('one', { requestId, action: 'report', taskId: 7, revision: 3, artefactId: 'notes' })).rejects.toThrow();
    await ready(connection, 'two');
    expect(connection.canSave()).toBe(false);
    await expect(connection.files('one', { requestId, action: 'cancel' })).rejects.toThrow();
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/phone/device', '/phone/open', '/phone/one/exports', '/phone/open',
    ]);
  });

  it.each(['release', 'expiry'])('renews after a long sleep following Files %s', async reason => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(filesLease())
      .mockResolvedValueOnce(done()).mockResolvedValueOnce(remote('two'));
    const connection = connect(request, native);
    await ready(connection, 'one');
    vi.useFakeTimers();
    const release = connection.filesPicker('one');
    suspendFor(70_000);
    expect(connection.state().scope?.id).toBe('one');
    if (reason === 'release') release();
    suspendFor(reason === 'release' ? 75_000 : 111_000);
    vi.useRealTimers();
    await ready(connection, 'two');
    expect(connection.canSave()).toBe(false);
  });

  it('uses the authenticated loopback stream with an offline hint until the scope expires', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const closed = vi.fn();
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(remote('one'))
      .mockImplementationOnce(async (_, init) => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: trial:1\nevent: change\ndata: {"gone":[7]}\n\n'));
          init?.signal?.addEventListener('abort', () => { controller.close(); closed(); }, { once: true });
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } }))
      .mockResolvedValueOnce(refusal(409, 'stale-scope')).mockResolvedValueOnce(remote('two'))
      .mockResolvedValueOnce(refusal(401, 'expired'));
    const connection = connect(request, native);
    window.dispatchEvent(new Event('offline'));
    await ready(connection, 'one');
    const receive = vi.fn();
    const subscription = connection.api.workspaceEvents('one', { after: 'trial:0' }, receive);
    await vi.waitFor(() => expect(receive).toHaveBeenCalledWith({
      type: 'change', change: expect.objectContaining({ at: 'trial:1', gone: [7] }),
    }));
    window.dispatchEvent(new Event('offline'));
    expect(connection.online()).toBe(true);
    expect(closed).not.toHaveBeenCalled();
    await connection.api.workspaceRenameTask('one', { taskId: 7, name: 'Rename once' });
    expect(closed).toHaveBeenCalledOnce();
    subscription.close();
    await ready(connection, 'two');
    await connection.info();
    window.dispatchEvent(new Event('online'));
    await connection.open();
    expect(connection.phase()).toBe('ended');
    expect(connection.state().scope).toBeNull();
    expect(connection.machine()).toBeNull();
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'device', 'open', 'one/api/desktop-workspace/events', 'one/api/desktop-workspace/tasks/7', 'open', 'two/api/info',
    ].map(path => native.origin + '/phone/' + path));
    for (const [, init] of request.mock.calls) {
      expect(init?.credentials).toBe('omit');
      expect(new Headers(init?.headers).get('X-Elevenex-Document')).toBe(native.secret);
    }
  });

  it('backs off after actual native host failures despite network hints and pauses on page hide', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(remote('one'))
      .mockResolvedValueOnce(refusal(503, 'host-unavailable')).mockResolvedValueOnce(done())
      .mockRejectedValueOnce(new TypeError('network')).mockResolvedValueOnce(remote('two'))
      .mockResolvedValueOnce(done()).mockResolvedValueOnce(remote('three')).mockResolvedValueOnce(done());
    const connection = connect(request, native);
    await ready(connection, 'one');
    vi.useFakeTimers();
    await connection.info();
    expect(connection.phase()).toBe('offline');
    expect(connection.state().scope).toBeNull();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(999);
    expect(request).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(connection.phase()).toBe('offline');
    await vi.advanceTimersByTimeAsync(1999);
    expect(request).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(connection.state().scope?.id).toBe('two');
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.state().scope).toBeNull();
    expect(request).toHaveBeenCalledTimes(7);
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.state().scope?.id).toBe('three');
  });

  it('still defers browser opens while offline and drops the browser lease on an offline event', async () => {
    const hint = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(lease('tab')).mockResolvedValueOnce(done())
      .mockResolvedValueOnce(refusal(401, 'unpaired'));
    const connection = connect(request);
    expect(connection.phase()).toBe('offline');
    expect(request).not.toHaveBeenCalled();
    hint.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await ready(connection, 'tab');
    hint.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    expect(connection.state().scope).toBeNull();
    hint.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(connection.phase()).toBe('pair'));
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/phone/open', '/phone/tab/close', '/phone/open']);
  });

  it('requires confirmed pairing, serializes attempts and closes once on page hide', async () => {
    let finish!: () => void;
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(refusal(401, 'unpaired'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(done()); }))
      .mockResolvedValueOnce(lease('one')).mockResolvedValueOnce(done())
      .mockResolvedValueOnce(lease('two')).mockResolvedValueOnce(done());
    const connection = connect(request);
    await vi.waitFor(() => expect(connection.phase()).toBe('pair'));
    const pairing = connection.pair('01234567', 'Pocket');
    await connection.pair('01234567', 'Pocket');
    expect(connection.phase()).toBe('confirm');
    expect(request).toHaveBeenCalledTimes(2);
    finish();
    await pairing;
    expect(connection.online()).toBe(true);
    window.dispatchEvent(new Event('pagehide'));
    expect(connection.state().scope).toBeNull();
    window.dispatchEvent(new Event('pageshow'));
    await ready(connection, 'two');
    TestBed.resetTestingModule();
    window.dispatchEvent(new Event('pageshow'));
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/phone/open', '/phone/pair', '/phone/open', '/phone/one/close', '/phone/open', '/phone/two/close',
    ]);
  });

  it('invalidates an expired scope once without replaying a write, and ignores ordinary conflicts', async () => {
    let opens = 0, mutations = 0;
    const request = vi.fn<typeof fetch>(async url => {
      if (url === '/phone/open') return lease('scope' + ++opens);
      if (String(url).endsWith('/close')) return done();
      mutations++;
      return refusal(409, mutations === 1 ? 'revision-changed' : 'stale-scope');
    });
    const connection = connect(request);
    await ready(connection, 'scope1');
    const edit = { taskId: 5, name: 'New name' };
    expect(await connection.api.workspaceRenameTask('scope1', edit)).toMatchObject({ ok: false, error: { reason: 'revision-changed' } });
    expect(connection.state().scope?.id).toBe('scope1');
    expect(await connection.api.workspaceRenameTask('scope1', edit)).toMatchObject({ ok: false, error: { code: 'stale-scope' } });
    await ready(connection, 'scope2');
    expect(mutations).toBe(2);
    expect(opens).toBe(2);
  });

  it('discards late responses after the page loses its lease and never silently re-pairs on 401', async () => {
    let complete!: (value: Response) => void;
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(lease('one'))
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
      .mockResolvedValueOnce(done())
      .mockResolvedValueOnce(lease('two'))
      .mockResolvedValueOnce(refusal(401, 'unpaired'));
    const connection = connect(request);
    await ready(connection, 'one');
    const stale = connection.info();
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    await ready(connection, 'two');
    complete(refusal(401, 'unpaired'));
    expect(await stale).toMatchObject({ ok: false, error: { code: 'stale-scope' } });
    expect(connection.state().scope?.id).toBe('two');
    await connection.info();
    expect(connection.phase()).toBe('pair');
    expect(connection.machine()).toBeNull();
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('lets logout retire the document without racing a second close against it', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(lease('one')).mockResolvedValueOnce(done());
    const connection = connect(request);
    await ready(connection, 'one');
    const result = connection.logout();
    expect(connection.state().scope).toBeNull();
    expect(await result).toBe(true);
    expect(connection.machine()).toBeNull();
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/phone/open', '/phone/logout']);
  });

  it('does not repeat a lost revocation and releases the old document on failure', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(lease('one')).mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(done());
    const connection = connect(request);
    await ready(connection, 'one');
    expect(await connection.logout()).toBe(false);
    expect(connection.message()).toContain('Couldn’t confirm');
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/phone/open', '/phone/logout', '/phone/one/close']);
  });

  it('releases an interrupted logout once and ignores its late failure after returning', async () => {
    let reject!: () => void;
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(lease('one'))
      .mockImplementationOnce(() => new Promise((_, fail) => { reject = () => fail(Error('lost')); }))
      .mockResolvedValueOnce(done()).mockResolvedValueOnce(lease('two')).mockResolvedValueOnce(done());
    const connection = connect(request);
    await ready(connection, 'one');
    const logout = connection.logout();
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    await ready(connection, 'two');
    reject();
    expect(await logout).toBe(false);
    expect(connection.state().scope?.id).toBe('two');
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/phone/open', '/phone/logout', '/phone/one/close', '/phone/open']);
  });

  it.each([401, 403])('offers the same recovery for an unconfirmed invitation (%i)', async status => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(refusal(401, 'unpaired')).mockResolvedValueOnce(refusal(status, 'forbidden'));
    const connection = connect(request);
    await vi.waitFor(() => expect(connection.phase()).toBe('pair'));
    await connection.pair('01234567', 'Pocket');
    expect(connection.phase()).toBe('pair');
    expect(connection.message()).toContain('start pairing again');
    expect(connection.message()).not.toContain('01234567');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('shows a useful rate limit message without putting the supplied code into errors', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(refusal(401, 'unpaired')).mockResolvedValueOnce(refusal(429, '12345678'));
    const connection = connect(request);
    await vi.waitFor(() => expect(connection.phase()).toBe('pair'));
    await connection.pair('12345678', 'My phone');
    expect(connection.phase()).toBe('pair');
    expect(connection.message()).toContain('Too many attempts');
    expect(connection.message()).not.toContain('12345678');
  });

  it('coalesces reads for the same task while preserving decoder identity and independent cancellation', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(lease('tab'))
      .mockImplementation(async path => String(path).endsWith('/close') ? done() : Response.json(['one', 'two']));
    const connection = connect(request);
    await ready(connection, 'tab');
    const target = { scopeId: 'tab', taskId: 7 }, resource = { kind: 'apps' } as const;
    const [size, first] = await Promise.all([
      connection.engine.request(target, resource, value => Array.isArray(value) ? value.length : 0),
      connection.engine.request(target, resource, value => Array.isArray(value) ? String(value[0]) : ''),
    ]);
    expect(size).toEqual({ ok: true, value: 2 });
    expect(first).toEqual({ ok: true, value: 'one' });
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/phone/open', '/phone/tab/api/desktop-workspace/tasks/7/apps']);
    const controller = new AbortController();
    const read = connection.engine.request(target, resource, () => 1, { signal: controller.signal });
    controller.abort();
    expect((await read).ok).toBe(false);
    expect((await connection.engine.request(target, resource, () => 2)).ok).toBe(true);
    const stale = await connection.engine.request({ ...target, scopeId: 'other' }, resource, () => 3);
    expect(stale).toMatchObject({ ok: false, error: { code: 'stale-scope' } });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('renews after a long sleep, leaves a short app switch alone and stops reconnecting after disposal', async () => {
    let opens = 0;
    const request = vi.fn<typeof fetch>(async url => url === '/phone/open' ? lease('scope' + ++opens) : done());
    const connection = connect(request);
    await ready(connection, 'scope1');
    const hidden = vi.spyOn(document, 'hidden', 'get');
    const clock = vi.spyOn(Date, 'now');
    function change(hide: boolean, at: number) {
      hidden.mockReturnValue(hide);
      clock.mockReturnValue(at);
      document.dispatchEvent(new Event('visibilitychange'));
    }
    change(true, 1000);
    change(false, 20_000);
    expect(opens).toBe(1);
    change(true, 21_000);
    change(false, 83_000);
    clock.mockRestore();
    await ready(connection, 'scope2');
    TestBed.resetTestingModule();
    change(true, 90_000);
    change(false, 170_000);
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/phone/open', '/phone/scope1/close', '/phone/open', '/phone/scope2/close']);
  });

  it('pins engine operations to exact paths and does not coalesce writes or repeat an uncertain save', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(lease('tab'))
      .mockImplementation(async path => String(path).endsWith('/close') ? done() : Response.json({ accepted: true }));
    const connection = connect(request);
    await ready(connection, 'tab');
    const target = { scopeId: 'tab', taskId: 7 }, generation = crypto.randomUUID();
    await connection.engine.request(target, { kind: 'terminals', terminalId: 3, part: 'commands', generation, after: 12 }, () => null);
    await connection.engine.request(target, { kind: 'apps', runId: generation, output: true, after: 8, limit: 600 }, () => null);
    const save = () => connection.engine.request(target, {
      kind: 'code', operation: 'write', body: { path: '/note.txt', identity: 'editor', revision: null, content: 'YQ==' },
    }, () => { throw new Error('Missing save receipt'); });
    const results = await Promise.all([save(), save()]);
    for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: 'outcome-unknown' } });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/phone/open',
      '/phone/tab/api/desktop-workspace/tasks/7/terminals/3/commands?generation=' + generation + '&after=12',
      '/phone/tab/api/desktop-workspace/tasks/7/apps/' + generation + '/output?after=8',
      '/phone/tab/api/code-workspaces/7/write', '/phone/tab/api/code-workspaces/7/write',
    ]);
  });
});
