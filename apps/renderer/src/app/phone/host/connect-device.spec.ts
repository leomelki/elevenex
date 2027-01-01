import { describe, expect, it, vi } from 'vitest';
import { ConnectDevice } from './connect-device';
import { PhoneDevice } from './phone-device';
import { PhoneGateway } from './phone-gateway';

const launch = { kind: 'connect', origin: 'http://127.0.0.1:53129', secret: 'a'.repeat(64) } as const;
const environment = { kind: 'remote', hostId: 'desk' } as const;
const lease = { machineId: 'studio', name: 'Studio', scope: { id: 'tab', environment } };
const signal = new AbortController().signal;
const initial = () => Response.json({ revision: 0, values: {} });
const receipt = (revision: number) => Response.json({ revision });

describe('Connect native device snapshots', () => {
  it('coalesces edits, protects pending sends until a receipt and serializes subsequent writes', async () => {
    let acknowledge!: (value: Response) => void;
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(initial())
      .mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; })).mockResolvedValueOnce(receipt(2));
    const mirror = new ConnectDevice(new PhoneGateway(request, launch));
    await mirror.load(signal);
    const device = new PhoneDevice(lease, () => mirror);
    const target = { taskId: 7, sessionId: 10 };
    const { identity } = await device.sessionChatDraftRead(environment, target);
    device.saveNavigation({ tab: 'desk' });
    const first = device.sessionChatDraftSave(environment, identity, { target, draft: { text: 'a' } });
    const pending = { id: crypto.randomUUID(), text: 'abc' };
    let ready = false;
    const next = device.sessionChatDraftSave(environment, identity, { target, draft: { text: '', pending } }).then(() => ready = true);
    const saving = mirror.flush();
    device.saveNavigation({ tab: 'threads' });
    await Promise.resolve();
    expect(ready).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    expect((await device.sessionChatDraftRead(environment, target)).draft.pending).toEqual(pending);
    acknowledge(receipt(1));
    await Promise.all([first, next, saving]);
    expect(ready).toBe(true);
    const writes = request.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init?.body)));
    expect(writes.map(item => item.revision)).toEqual([0, 1]);
    expect(writes[1].values['elevenex.phone.v1.studio.navigation']).toBe('{"tab":"threads"}');
    expect(writes[0].values['elevenex.phone.v1.studio.drafts']).toContain(pending.id);
    expect(JSON.stringify(writes)).not.toContain(launch.secret);
    mirror.dispose();
  });

  it('reconciles an unconfirmed save before retry and preserves other keys after a conflict', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(initial()).mockRejectedValueOnce(Error('lost'))
      .mockResolvedValueOnce(Response.json({ revision: 1, values: { drafts: 'here' } }))
      .mockResolvedValueOnce(Response.json({}, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ revision: 2, values: { drafts: 'here', other: 'safe' } }))
      .mockResolvedValueOnce(receipt(3));
    const mirror = new ConnectDevice(new PhoneGateway(request, launch));
    await mirror.load(signal);
    mirror.setItem('drafts', 'here');
    expect(await mirror.flush()).toBe(false);
    expect(mirror.issue()).toBeTruthy();
    expect(await mirror.retry()).toBe(true);
    expect(request).toHaveBeenCalledTimes(3);
    mirror.setItem('drafts', 'new');
    expect(await mirror.flush()).toBe(false);
    expect(await mirror.retry()).toBe(true);
    expect(JSON.parse(String(request.mock.calls[5]?.[1]?.body))).toEqual({ revision: 2, values: { drafts: 'new', other: 'safe' } });
    expect(mirror.issue()).toBe('');
    mirror.dispose();
  });

  it('never overwrites another writer or treats a failed receipt as a saved draft', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(initial()).mockResolvedValueOnce(receipt(0))
      .mockResolvedValueOnce(Response.json({ revision: 1, values: { drafts: 'theirs' } }));
    const mirror = new ConnectDevice(new PhoneGateway(request, launch));
    await mirror.load(signal);
    mirror.setItem('drafts', 'mine');
    const saved = mirror.committed();
    expect(await mirror.flush()).toBe(false);
    expect(await saved).toBe(false);
    mirror.setItem('drafts', 'latest');
    expect(await mirror.retry()).toBe(false);
    expect(mirror.getItem('drafts')).toBe('latest');
    expect(mirror.issue()).toContain('elsewhere');
    expect(request).toHaveBeenCalledTimes(3);
    mirror.dispose();
  });

  it('rejects malformed or oversized snapshots before opening', async () => {
    for (const data of [{ revision: -1, values: {} }, { revision: 1.5, values: {} }, { revision: 0, values: [] },
      { revision: 0, values: { a: 1 } }, { revision: 0, values: { ['a'.repeat(1025)]: '' } },
      { revision: 0, values: Object.fromEntries(Array.from({ length: 129 }, (_, n) => [n, ''])) },
      { revision: 0, values: { drafts: '€'.repeat(1024 * 1024) } }]) {
      const mirror = new ConnectDevice(new PhoneGateway(async () => Response.json(data), launch));
      await expect(mirror.load(signal)).rejects.toThrow();
      mirror.dispose();
    }
  });

  it('bounds the UTF-8 request and cancels pending work on disposal', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(initial());
    const mirror = new ConnectDevice(new PhoneGateway(request, launch));
    await mirror.load(signal);
    mirror.setItem('drafts', '€'.repeat(1024 * 1024));
    expect(await mirror.flush()).toBe(false);
    expect(request).toHaveBeenCalledOnce();
    mirror.dispose();
    const other = new ConnectDevice(new PhoneGateway(async () => initial(), launch));
    await other.load(signal);
    other.setItem('drafts', 'local');
    const pending = other.committed();
    other.dispose();
    expect(await pending).toBe(false);
    expect(() => other.setItem('drafts', 'late')).toThrow();
  });
});
