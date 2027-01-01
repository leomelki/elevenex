import { describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../backend/http/client';
import { PhoneEngine, type CodeResource } from './phone-engine';

const scope = { id: 'tab', environment: { kind: 'local' as const } };
const target = { scopeId: scope.id, taskId: 7 };
const file = { identity: '1'.repeat(64), path: '/test' };

function connect(request: typeof fetch) {
  const client = new HttpClient({ baseUrl: id => '/phone/' + id, fetch: request });
  client.select(scope);
  const engine = new PhoneEngine(client);
  engine.select(scope.id);
  return { engine, client };
}

describe('phone tool requests', () => {
  it('encodes only the scoped directory query and bounds its view, cursor, UTF-8 bytes and page size', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ items: [], nextCursor: null }));
    const { engine } = connect(fetch);
    const signal = new AbortController().signal;
    const query = { view: 'unread', query: 'map & a/b', limit: 40, cursor: '0.' + 'a'.repeat(64) } as const;
    expect(await engine.threads(scope.id, query, signal)).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledWith('/phone/tab/api/desktop-workspace/threads?view=unread&query=map+%26+a%2Fb&cursor=' +
      query.cursor + '&limit=40', expect.objectContaining({ method: 'GET' }));
    for (const invalid of [{ limit: 101 }, { limit: 0 }, { query: '界'.repeat(214) }, { cursor: 'a&view=all' }]) {
      expect(() => engine.threads(scope.id, { ...query, ...invalid }, signal)).toThrow();
    }
    expect(await engine.threads('old', query, signal)).toMatchObject({ error: { code: 'stale-scope' } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('uses the host-owned app output size and only the optional after cursor', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
    const { engine } = connect(fetch);
    const runId = crypto.randomUUID();
    const base = '/phone/tab/api/desktop-workspace/tasks/7/apps/' + runId + '/output';
    for (const after of [undefined, 0, 100]) {
      await engine.request(target, { kind: 'apps', runId, output: true, limit: 500, after }, () => true);
    }
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([base, base + '?after=0', base + '?after=100']);
    expect(() => engine.request(target, { kind: 'apps', runId, output: true, after: -1 }, () => true)).toThrow();
  });

  it('never coalesces mutations or treats malformed receipts as failed reads', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
    const { engine } = connect(fetch);
    const actions: CodeResource[] = [
      { kind: 'code', operation: 'write', body: { ...file, revision: null, content: '' } },
      { kind: 'code', operation: 'mkdir', body: file },
      { kind: 'code', operation: 'rename', body: { ...file, target: '/renamed' } },
      { kind: 'code', operation: 'delete', body: { ...file, revision: '2'.repeat(64) } },
      { kind: 'code', operation: 'search-cancel', body: { identity: file.identity, id: crypto.randomUUID() } },
    ];
    for (const action of actions) {
      const bad = () => { throw new Error('Rejected receipt'); };
      const replies = await Promise.all([engine.request(target, action, bad), engine.request(target, action, bad)]);
      for (const result of replies) expect(result).toMatchObject({ ok: false, error: { code: 'outcome-unknown' } });
      expect(fetch).toHaveBeenLastCalledWith('/phone/tab/api/code-workspaces/7/' + action.operation,
        expect.objectContaining({ method: 'POST', body: JSON.stringify('body' in action ? action.body : undefined) }));
    }
    expect(fetch).toHaveBeenCalledTimes(actions.length * 2);
  });

  it('cancels independent reads without aborting a dispatched write and refuses a stale target', async () => {
    const requests: AbortSignal[] = [];
    const { engine, client } = connect(async (_, init) => {
      requests.push(init!.signal!);
      return Response.json({});
    });
    const owner = new AbortController();
    const read = engine.request(target, { kind: 'code', operation: 'directory', body: file }, () => true, owner);
    const write = engine.request(target, { kind: 'code', operation: 'mkdir', body: file }, () => true, owner);
    owner.abort();
    expect(requests.map(signal => signal.aborted)).toEqual([true, false]);
    expect((await read).ok).toBe(false);
    expect((await write).ok).toBe(true);
    engine.select(null);
    client.select(null);
    expect(await engine.request(target, { kind: 'code' }, () => true)).toMatchObject({ error: { code: 'stale-scope' } });
    expect(requests).toHaveLength(2);
  });
});
