import { describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../backend/http/client';
import { CodeSession } from '../code/code-session';
import { type TextFile } from '../code/code-read';
import { at } from '../code/editor-commands';
import { readReply } from '../desk/reply-writing';
import { BriefWriting } from '../work/brief-writing';
import { StartDraft } from '../work/start-draft';
import { ConnectDevice } from './connect-device';
import { PhoneDevice } from './phone-device';
import { PhoneEngine } from './phone-engine';
import { PhoneGateway } from './phone-gateway';

const launch = { kind: 'connect', origin: 'http://127.0.0.1:53129', secret: 'a'.repeat(64) } as const;
const environment = { kind: 'remote', hostId: 'desk' } as const;
const scope = { id: 'old-lease', environment };
const workspace = { projectId: 1, repoId: 2, branchName: 'work' };
const target = { scopeId: scope.id, taskId: 7, identity: 'checkout', workspace };
const source: TextFile = { kind: 'file', path: 'src/test.ts', content: 'original disk text',
  revision: '1'.repeat(64), eol: '\r\n', bom: true, readOnly: '' };
const edit = (text: string) => ({ text, range: at(0) });

function handset() {
  const snapshots = new Map<string, { revision: number; values: Record<string, string> }>();
  const data = (machine = 'studio') => snapshots.get(machine) ?? { revision: 0, values: {} };
  const open = async (machineId = 'studio') => {
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(launch.origin + '/phone/device');
      const current = data(machineId);
      if (!init?.body) return Response.json(current);
      const { revision, values } = JSON.parse(String(init.body));
      if (revision !== current.revision) return Response.json({}, { status: 409 });
      snapshots.set(machineId, { revision: revision + 1, values });
      return Response.json({ revision: revision + 1 });
    });
    const mirror = new ConnectDevice(new PhoneGateway(request, launch));
    await mirror.load(new AbortController().signal);
    const device = new PhoneDevice({ machineId, name: 'Computer', scope }, () => mirror);
    const session = new CodeSession(device.writing);
    return { mirror, device, session, request };
  };
  return { data, open };
}

function host(request: typeof fetch) {
  const client = new HttpClient({ baseUrl: () => '/phone/tab', fetch: request });
  client.select(scope);
  const engine = new PhoneEngine(client);
  engine.select(scope.id);
  return engine;
}

describe('Connect writing across document restarts', () => {
  it('coalesces independent files and machines, excludes private files and clears only a discarded draft', async () => {
    const { open, data } = handset(), a = await open();
    const original = a.session.open(target, source)!;
    original.update(edit('unfinished'));
    original.update(edit('latest edit'));
    a.session.open({ ...target, taskId: 8 }, source)!.update(edit(''));
    for (const path of ['.env.local', 'dev/credentials.json', 'key.pem', 'id_rsa']) {
      a.session.open(target, { ...source, path })!.update(edit('private material'));
    }
    expect(await a.mirror.flush()).toBe(true);
    expect(a.request).toHaveBeenCalledTimes(2);
    for (const value of ['private material', source.content, 'unfinished', launch.secret, scope.id]) {
      expect(JSON.stringify(data())).not.toContain(value);
    }
    a.mirror.dispose();
    original.update(edit('late input'));
    const b = await open('second');
    expect(b.session.unsaved()).toHaveLength(0);
    b.session.open(target, source)!.update(edit('second machine'));
    await b.mirror.flush();
    b.mirror.dispose();
    const back = await open();
    expect(back.session.unsaved()).toHaveLength(2);
    const doc = back.session.open({ ...target, scopeId: 'renewed' }, source)!;
    expect(doc.text()).toBe('latest edit');
    expect(doc.dirty()).toBe(true);
    back.session.forget(doc, true);
    doc.update(edit('late input after discard'));
    await back.mirror.flush();
    back.mirror.dispose();
    const next = await open();
    expect(next.session.find(7, source.path)).toBeUndefined();
    const empty = next.session.open({ ...target, taskId: 8 }, source)!;
    expect(empty.text()).toBe('');
    expect(empty.dirty()).toBe(true);
    next.device.erase();
    empty.update(edit('too late'));
    await next.mirror.flush();
    expect(Object.values(data().values).every(item => !item || item === '[]' || item === 'null')).toBe(true);
    expect(JSON.stringify(data('second'))).toContain('second machine');
    next.mirror.dispose();
  });

  it('blocks branch, checkout and disk changes until fresh comparison and explicit Save', async () => {
    const { open, data } = handset(), a = await open();
    a.session.open(target, source)!.update(edit('my version'));
    await a.mirror.flush();
    a.mirror.dispose();
    const back = await open(), request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ revision: '4'.repeat(64) }));
    const engine = host(request), doc = back.session.find(7, source.path)!;
    await doc.save(engine, target);
    for (const moved of [{ ...target, identity: 'replacement' }, { ...target, workspace: { ...workspace, branchName: 'other' } },
      { ...target, workspace: { ...workspace, repoId: 9 } }]) {
      expect(back.session.open(moved, source)?.matches(moved)).toBe(false);
      await doc.save(engine, moved);
    }
    const disk = { ...source, revision: '3'.repeat(64), content: 'external' };
    back.session.open(target, disk);
    expect(doc.latest()).toEqual(disk);
    await doc.save(engine, target);
    doc.keepDraft();
    await back.mirror.flush();
    expect(request).not.toHaveBeenCalled();
    await doc.save(engine, target);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).revision).toBe(disk.revision);
    await back.mirror.flush();
    expect(JSON.stringify(data())).not.toContain('my version');
    back.mirror.dispose();
  });

  it('does not save either disk response when a watcher invalidates an untouched editor', async () => {
    const { open, data } = handset(), a = await open();
    const doc = a.session.open(target, source)!;
    doc.reconcile({ ...source, content: 'new disk text', revision: '2'.repeat(64) }, true);
    expect(doc.latest()).toBeTruthy();
    await a.mirror.flush();
    expect(data().values).toEqual({});
    a.mirror.dispose();
  });

  it('recovers a missing device receipt without losing newer input or overwriting another writer', async () => {
    const { open, data } = handset(), a = await open();
    const doc = a.session.open(target, source)!;
    doc.update(edit('first draft'));
    a.request.mockRejectedValueOnce(Error('lost receipt'));
    expect(await a.mirror.flush()).toBe(false);
    doc.update(edit('newer'));
    expect(await a.mirror.retry()).toBe(true);
    expect(JSON.stringify(data())).toContain('newer');
    const b = await open();
    b.session.open(target, source)!.update(edit('different window'));
    await b.mirror.flush();
    b.mirror.dispose();
    doc.update(edit('local only'));
    expect(await a.mirror.flush()).toBe(false);
    expect(await a.mirror.retry()).toBe(false);
    expect(doc.text()).toBe('local only');
    expect(JSON.stringify(data())).toContain('different window');
    a.mirror.dispose();
  });

  it('retains failed and interrupted saves, never replays, and reconciles a matching disk read', async () => {
    const { open, data } = handset(), a = await open();
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({}, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ revision: '3'.repeat(64) }));
    const engine = host(request), doc = a.session.open(target, source)!;
    doc.update(edit('in flight'));
    await doc.save(engine, target);
    expect(doc.dirty()).toBe(true);
    doc.reconcile(source);
    await doc.save(engine, target, () => false);
    expect(doc.needsCheck()).toBe(true);
    await a.mirror.flush();
    expect(JSON.stringify(data())).toContain('in flight');
    a.mirror.dispose();
    const back = await open();
    const restored = back.session.open(target, { ...source, content: 'in flight', revision: '3'.repeat(64) })!;
    expect(restored.dirty()).toBe(false);
    await back.mirror.flush();
    expect(JSON.stringify(data())).not.toContain('in flight');
    expect(request).toHaveBeenCalledTimes(2);
    back.mirror.dispose();
  });

  it('keeps oversized UTF-8 edits in memory and preserves the chat quota and previous durable text', async () => {
    const { open, data } = handset(), { device, session, mirror } = await open();
    const file = session.open(target, source)!;
    file.update(edit('last durable version'));
    await mirror.flush();
    const large = '€'.repeat(300_000);
    file.update(edit(large));
    const chat = { taskId: 7, sessionId: 10 };
    const { identity } = await device.sessionChatDraftRead(environment, chat);
    const saving = device.sessionChatDraftSave(environment, identity, { target: chat, draft: { text: '界'.repeat(256_000) } });
    await mirror.flush();
    await saving;
    expect(device.writing?.warning()).toContain('Copy');
    expect(file.text()).toBe(large);
    expect(JSON.stringify(data())).toContain('last durable version');
    expect(JSON.stringify(data())).toContain('界'.repeat(256_000));
    file.update(edit('fits'));
    await mirror.flush();
    expect(device.writing?.warning()).toBe('');
    expect(JSON.stringify(data())).toContain('fits');
    mirror.dispose();
  });

  it('retains separate prepared and new briefs, without submit identifiers or agent authority', async () => {
    const { open, data } = handset(), a = await open();
    const book = new BriefWriting(a.device.writing!);
    book.restore();
    const prepared = new StartDraft(), other = new StartDraft();
    prepared.pending.set({ taskId: 13, sessionId: 22, delivery: 'delivery-secret', projectId: 1, projectName: 'Atlas',
      repository: 'workspace', mode: 'lead', source: 'unused', manual: false, taskBranch: 'work',
      input: { repoId: 2, name: 'title', requestId: 'request-secret' } });
    prepared.text.set('planned writing');
    prepared.agent.set({ kind: 'provider', id: 'provider-secret', label: 'model-secret' });
    prepared.limits.set({ parallel: 3, assignments: 6, integrate: true, builder: 'team-secret', verifier: null, investigator: null });
    other.text.set('another brief');
    other.branch.set('fix/retries');
    book.record({ draft: prepared, path: '/new' }, true);
    book.record({ draft: other, path: '/new' }, false);
    await a.mirror.flush();
    a.mirror.dispose();
    expect(JSON.stringify(data())).not.toMatch(/secret|integrate|applying|delivery|requestId/);
    const back = await open();
    const drafts = new BriefWriting(back.device.writing!).restore();
    const saved = drafts.find(item => item.saved)!.draft;
    expect(saved.pending()).toMatchObject({ taskId: 13, sessionId: 22, projectId: 1, mode: 'lead', taskBranch: 'work' });
    expect(saved.text()).toBe('planned writing');
    expect(saved.agent()).toBeNull();
    expect(saved.review()).toBe(true);
    expect(drafts.find(item => !item.saved)?.draft.branch()).toBe('fix/retries');
    back.mirror.dispose();
  });

  it('does not evict earlier replies at the slot limit and retries when a slot is freed', async () => {
    const { open } = handset(), a = await open(), writing = a.device.writing!;
    const key = (n: number) => JSON.stringify([1, 2, n, 'main', 0, 'lead', '']);
    writing.restore('reply', readReply);
    for (let n = 1; n <= 49; n++) writing.update('reply', key(n), { key: key(n), text: 'reply ' + n });
    await a.mirror.flush();
    expect(writing.warning()).toContain('reply');
    const b = await open();
    const records = new Map(b.device.writing!.restore('reply', readReply));
    expect(records.size).toBe(48);
    expect(records.get(key(1))).toBe('reply 1');
    expect(records.has(key(49))).toBe(false);
    b.mirror.dispose();
    writing.update('reply', key(1), null);
    await a.mirror.flush();
    expect(writing.warning()).toBe('');
    a.mirror.dispose();
    const c = await open(), recovered = new Map(c.device.writing!.restore('reply', readReply));
    expect(recovered.get(key(49))).toBe('reply 49');
    expect(recovered.has(key(1))).toBe(false);
    c.mirror.dispose();
  });
});
