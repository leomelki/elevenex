import { afterEach, describe, expect, it } from 'vitest';
import type { SessionChatDraftTarget, SessionChatDraftText } from '@elevenex/shared';
import { PhoneDevice } from './phone-device';

const local = { kind: 'local' } as const;
const a = { taskId: 10, sessionId: 5 };
function device(machineId = 'mac', id = 'lease-1') {
  return new PhoneDevice({ machineId, name: 'Studio', scope: { id, environment: local } }, () => localStorage);
}
async function save(store: PhoneDevice, target: SessionChatDraftTarget, draft: SessionChatDraftText) {
  const snapshot = await store.sessionChatDraftRead(local, target);
  await store.sessionChatDraftSave(local, snapshot.identity, { target, draft });
}

describe('phone drafts', () => {
  afterEach(() => localStorage.clear());

  it('isolates same-number tasks, machines and document writers while surviving a lease change', async () => {
    const first = device();
    const pending = { id: crypto.randomUUID(), text: 'Is this delivered?' };
    await save(first, a, { text: 'unfinished', pending });
    const second = device('mac', 'lease-2');
    expect((await second.sessionChatDraftRead(local, a)).draft).toEqual({ text: 'unfinished', pending });
    expect((await second.sessionChatDraftRead(local, { ...a, taskId: 11 })).draft.text).toBe('');
    expect((await device('other').sessionChatDraftRead(local, a)).draft.text).toBe('');
    expect(JSON.stringify(localStorage)).not.toContain('lease-1');
    const before = await first.sessionChatDraftRead(local, a);
    await expect(second.sessionChatDraftSave(local, before.identity, { target: a, draft: { text: 'wrong' } })).rejects.toThrow();
    await save(second, a, { text: 'updated' });
    await expect(save(first, a, { text: 'stale' })).rejects.toThrow();
    expect((await device().sessionChatDraftRead(local, a)).draft.text).toBe('updated');
  });

  it('moves a creation draft once and clears only this machine on sign-out', async () => {
    const mac = device(), other = device('other');
    const creating = { taskId: 10, sessionId: null };
    await save(mac, creating, { text: 'Start here' });
    await save(other, a, { text: 'Different' });
    const snapshot = await mac.sessionChatDraftRead(local, creating);
    await mac.sessionChatDraftSave(local, snapshot.identity, { target: a, draft: snapshot.draft, fromCreation: true });
    expect(mac.drafts().map(entry => entry.target)).toEqual([a]);
    mac.saveNavigation({ tab: 'threads' });
    expect(mac.erase()).toBe(true);
    mac.saveNavigation({ tab: 'desk' });
    expect(device().drafts()).toHaveLength(0);
    expect(device().readNavigation()).toBeNull();
    expect(device('other').drafts()).toHaveLength(1);
    await expect(save(mac, a, { text: 'late' })).rejects.toThrow();
  });

  it('refuses overflow without evicting earlier unsent drafts or damaged storage', async () => {
    const mac = device();
    for (let i = 1; i <= 48; i++) await save(mac, { taskId: i, sessionId: i }, { text: 'Draft ' + i });
    await expect(save(mac, { taskId: 49, sessionId: 49 }, { text: 'last' })).rejects.toThrow();
    expect(device().drafts()).toHaveLength(48);
    localStorage.setItem(localStorage.key(0)!, '[{"target":null}]');
    const broken = device();
    expect(broken.storageError()).toBeTruthy();
    await expect(save(broken, a, { text: 'override' })).rejects.toThrow();
  });
});
