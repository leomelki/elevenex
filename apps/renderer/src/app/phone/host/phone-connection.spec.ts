import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhoneConnection } from './phone-connection';
import { PHONE_FETCH } from './phone-gateway';

const lease = (id: string) => Response.json({ machineId: 'desk', name: 'Computer', scope: { id, environment: { kind: 'local' } } });
const refusal = (status: number, code: string) => Response.json({ code, message: 'Refused' }, { status });
const done = () => new Response(null, { status: 204 });
const connect = (request: typeof fetch) => {
  TestBed.configureTestingModule({ providers: [PhoneConnection, { provide: PHONE_FETCH, useValue: request }] });
  return TestBed.inject(PhoneConnection);
};
const ready = (connection: PhoneConnection, id: string) => vi.waitFor(() => expect(connection.state().scope?.id).toBe(id));

describe('phone document lease ownership', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); });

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
