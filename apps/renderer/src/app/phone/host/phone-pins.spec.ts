import { afterEach, describe, expect, it, vi } from 'vitest';
import { workspaceSession, workspaceTask } from '../../testing/samples';
import { ConnectDevice } from './connect-device';
import { PhoneDevice } from './phone-device';
import { PhoneGateway } from './phone-gateway';
import { threadPage, threadPath } from './thread-http';

const launch = { kind: 'connect', origin: 'http://127.0.0.1:53129', secret: 'a'.repeat(64) } as const;
const device = (machineId = 'mac', store: Storage | ConnectDevice = localStorage) =>
  new PhoneDevice({ machineId, name: 'Studio', scope: { id: 'tab', environment: { kind: 'local' } } }, () => store);
const pin = (sessionId: number) => ({ projectId: 7, taskId: 11, sessionId });
const key = 'elevenex.phone.v1.mac.pins';

describe('phone pin storage', () => {
  afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

  it('only writes up to eight distinct triples and keeps order, isolation and erasure across documents', () => {
    const mac = device(), other = device('other');
    expect(mac.pins.add({ ...pin(1), ...{ name: 'Private' } })).toBe(true);
    for (let i = 2; i <= 8; i++) expect(mac.pins.add(pin(i))).toBe(true);
    expect(mac.pins.add(pin(9))).toBe(false);
    expect(mac.pins.moveUp(mac.pins.items()[1]!)).toBe(true);
    expect(localStorage.getItem(key)).toBe('[[7,11,2],[7,11,1],[7,11,3],[7,11,4],[7,11,5],[7,11,6],[7,11,7],[7,11,8]]');
    const fresh = device();
    expect(fresh.pins.items()).toEqual(mac.pins.items());
    expect(fresh.pins.remove(fresh.pins.items()[0]!)).toBe(true);
    expect(fresh.pins.add({ ...pin(1), taskId: 42 })).toBe(false);
    expect(mac.pins.remove(mac.pins.items()[0]!)).toBe(false);
    expect(mac.pins.error()).toContain('another window');
    expect(mac.pins.items()).toEqual(fresh.pins.items());
    expect(other.pins.items()).toEqual([]);
    other.pins.add(pin(42));
    expect(mac.erase()).toBe(true);
    expect(mac.pins.add(pin(13))).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
    expect(device('other').pins.items()).toEqual([pin(42)]);
  });

  it('protects invalid data, rejects excessive records and reports quota failures without a phantom pin', () => {
    for (const raw of ['x', ' '.repeat(513), '[[0,11,1]]', '[[1,2,3,4]]', '[[1,2,3],[2,3,3]]',
      '[[7,11,9007199254740992]]', JSON.stringify(Array.from({ length: 9 }, (_, i) => [7, 11, i + 1]))]) {
      localStorage.setItem(key, raw);
      const { pins, storageError } = device();
      expect(pins.items()).toEqual([]);
      expect(pins.error()).toBeTruthy();
      expect(storageError()).toBe('');
      expect(pins.add(pin(1))).toBe(false);
      expect(localStorage.getItem(key)).toBe(raw);
    }
    localStorage.clear();
    const { pins } = device();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('full'); });
    expect(pins.add(pin(3))).toBe(false);
    expect(pins.items()).toEqual([]);
    expect(pins.error()).toContain('storage');
  });

  it('uses the private Connect mirror only, honors entry limits and retries a failed receipt through the existing batch', async () => {
    const open = async (values: Record<string, string>) => {
      const initial = () => Response.json({ revision: 0, values });
      const request = vi.fn<typeof fetch>().mockResolvedValueOnce(initial()).mockRejectedValueOnce(Error('lost'))
        .mockResolvedValueOnce(initial()).mockResolvedValueOnce(Response.json({ revision: 1 }));
      const mirror = new ConnectDevice(new PhoneGateway(request, launch));
      await mirror.load(new AbortController().signal);
      return { request, mirror, pins: device('mac', mirror).pins };
    };
    const { request, mirror, pins } = await open({ [key]: '[[7,11,1]]' });
    expect(pins.items()).toEqual([pin(1)]);
    expect(pins.add(pin(2))).toBe(true);
    expect(await mirror.flush()).toBe(false);
    expect(mirror.issue()).toBeTruthy();
    expect(await mirror.retry()).toBe(true);
    expect(JSON.parse(String(request.mock.calls[3]?.[1]?.body)).values[key]).toBe('[[7,11,1],[7,11,2]]');
    expect(localStorage.length).toBe(0);
    mirror.dispose();
    const full = await open(Object.fromEntries(Array.from({ length: 128 }, (_, i) => [String(i), ''])));
    expect(full.pins.add(pin(3))).toBe(false);
    expect(full.mirror.issue()).toBe('');
    expect(full.pins.error()).toBeTruthy();
    full.mirror.dispose();
  });
});

describe('exact thread protocol', () => {
  const request = { view: 'all', ids: [13, 29] } as const;
  const row = (sessionId: number) => ({ task: workspaceTask(11), session: workspaceSession(sessionId, 11) });
  it('sends only canonical lookup fields', () => {
    expect(threadPath(request)).toBe('/api/desktop-workspace/threads?view=all&ids=13.29');
    for (const ids of [[], [0], [1, 1], [1.5], [2 ** 53], Array.from({ length: 9 }, (_, i) => i + 1)]) {
      expect(() => threadPath({ ...request, ids })).toThrow();
    }
    for (const mixed of [{ query: '' }, { limit: 1 }, { cursor: 'a' }]) {
      expect(() => threadPath({ ...request, ...mixed })).toThrow();
    }
  });

  it('rejects foreign, repeated, out-of-order, archived, malformed and paginated matches', () => {
    const first = row(13);
    expect(threadPage({ items: [row(29)], nextCursor: null }, request).items).toHaveLength(1);
    for (const items of [[row(14)], [first, first], [row(29), first], [{ ...first, task: workspaceTask(99) }],
      [{ ...first, task: workspaceTask(11, { projectId: 0 }) }], [{ ...first, session: workspaceSession(13, 11, { status: 'archived' }) }]]) {
      expect(() => threadPage({ items, nextCursor: null }, request)).toThrow();
    }
    expect(() => threadPage({ items: [first], nextCursor: 'more' }, request)).toThrow();
  });
});
