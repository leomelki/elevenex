import { afterEach, describe, expect, it } from 'vitest';
import { deferredReply, launch, resetPhone } from '../../../../preview/phone/work/work-test';
import { WorkFixture, problem, response } from '../../../../preview/phone/work/work-fixture';
import { olderTasks } from '../../../../preview/phone/thread-fixture';
import { startingTasks } from '../../../../preview/phone/phone-data';
import { PhoneConnection } from '../host/phone-connection';

const key = 'elevenex.phone.v1.phone-preview.pins';
const pins = [[2, 1319, 3002], [1, 11, 101], [2, 1319, 3001], [3, 14, 104],
  [1, 15, 105], [2, 16, 106], [3, 17, 107], [1, 18, 108]];
const lookup = (query: URLSearchParams) => {
  const tasks = [...startingTasks(), ...olderTasks()];
  return response({ items: query.get('ids')!.split('.').flatMap(id => {
    const task = tasks.find(t => t.sessions.items.some(s => s.id === Number(id)));
    return task ? [{ task, session: task.sessions.items.find(s => s.id === Number(id)) }] : [];
  }), nextCursor: null });
};

function trial(saved = pins) {
  const host = new WorkFixture();
  host.phone.manyThreads();
  if (saved.length) localStorage.setItem(key, JSON.stringify(saved));
  host.on('GET', '/threads', ({ query }) => query.has('ids') ? lookup(query) : undefined);
  const reads = () => host.calls.filter(c => c.path === '/threads' && c.query.has('ids'));
  return { host, reads };
}

describe('pinned phone conversations', () => {
  afterEach(resetPhone);

  it('restores pins and drafts on the Connect document without cookies, Web Storage or a URL change', async () => {
    const { host, reads } = trial([]);
    const native = { kind: 'connect', origin: 'http://127.0.0.1:53129', secret: 'b'.repeat(64) } as const;
    let snapshot: { revision: number; values: Record<string, string> } = { revision: 0, values: {} };
    const request: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      expect(init?.credentials).toBe('omit');
      expect(new Headers(init?.headers).get('X-Elevenex-Document')).toBe(native.secret);
      if (url.pathname === '/phone/device') {
        if (!init?.body) return response(snapshot);
        const { revision, values } = JSON.parse(String(init.body));
        snapshot = { revision: revision + 1, values };
        return response({ revision: snapshot.revision });
      }
      const result = await host.fetch(input, { ...init, credentials: 'same-origin' });
      if (url.pathname !== '/phone/open') return result;
      const lease = await result.json();
      return response({ ...lease, scope: { id: lease.scope.id, environment: { kind: 'remote', hostId: 'desk' } } });
    };
    const start = () => launch('/phone/', host, { launch: native, request });
    const first = start();
    await first.click('thread-3002');
    await first.set('composer', 'Unsent');
    await first.click('pin-thread');
    await first.tab('threads');
    await first.wait('[data-thread="3002"] .draft');
    expect(await first.app.debugElement.injector.get(PhoneConnection).device?.flush()).toBe(true);
    expect(snapshot.values[key]).toBe('[[2,1319,3002]]');
    expect(localStorage.length + sessionStorage.length).toBe(0);
    resetPhone();
    const second = start();
    await second.wait('[data-thread="3002"] .draft');
    await second.click('thread-3002');
    await second.until(() => second.field('composer').value === 'Unsent');
    expect(second.find('pin-thread')?.textContent?.trim()).toBe('Unpin');
    expect(reads()).toHaveLength(2);
    expect(location.pathname + location.search + location.hash).toBe('/phone/');
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(host.phone.sent).toEqual([]);
  });

  it('refuses to open chat if the task changes project between lookup and tap', async () => {
    const { host } = trial(pins.slice(0, 1));
    const { click, wait, find, element } = launch('/threads', host);
    await wait('thread-3002');
    host.on('GET', '/tasks', async ({ query, original }) => {
      if (query.get('session') !== '3002') return;
      const page = await (await original()).json();
      return response({ ...page, items: page.items.map((row: { id: number }) =>
        row.id === 1319 ? { ...row, projectId: 3, projectName: 'Another project' } : row) });
    });
    await click('thread-3002');
    await wait('ex-phone-chat [role=alert]');
    expect(element.textContent).toContain('no longer matches');
    expect(find('composer')).toBeNull();
    expect(host.calls.some(call => call.path.includes('/chat'))).toBe(false);
  });

  it('keeps the empty list unchanged and adds a nested off-page worker from Desk without altering the chat', async () => {
    const { host, reads } = trial([]);
    const { tab, wait, find, click, set, until } = launch('/threads', host);
    await wait('more-threads');
    expect(find('ex-phone-pinned-group')).toBeNull();
    await tab('desk');
    await click('thread-3002');
    await set('composer', 'Unsent trail notes');
    await click('pin-thread');
    expect(find('pin-thread')?.textContent?.trim()).toBe('Unpin');
    expect(localStorage.getItem(key)).toBe('[[2,1319,3002]]');
    expect(reads()).toHaveLength(0);
    await tab('threads');
    await until(() => find('thread-3002')?.textContent?.includes('Draft'));
    expect(find('thread-3002')?.textContent).toContain('Rowan');
    await click('thread-3002');
    await until(() => find('composer') instanceof HTMLTextAreaElement);
    expect(location.pathname).toBe('/threads/1319/3002');
    expect(find('composer')).toHaveProperty('value', 'Unsent trail notes');
    await click('pin-thread');
    await tab('threads');
    await wait('more-threads');
    expect(find('ex-phone-pinned-group')).toBeNull();
    expect(reads()).toHaveLength(1);
    expect(host.phone.sent).toEqual([]);
  });

  it('looks up eight in one scoped GET, shows recent work once, keeps user order and preserves filters', async () => {
    const { host, reads } = trial();
    const { element, live, wait, click, set, tab, find, until } = launch('/threads', host);
    const shown = () => [...element.querySelectorAll<HTMLElement>('ex-phone-pinned-group ex-fold:not([inert]) [data-thread]')]
      .map(el => Number(el.dataset['thread']));
    await live();
    await wait('thread-3002');
    await wait('more-threads');
    expect(reads().map(c => c.query.toString())).toEqual(['view=all&ids=3002.101.3001.104.105.106.107.108']);
    expect(host.calls.some(c => c.path.includes('/chat') || c.method !== 'GET')).toBe(false);
    expect(shown()).toEqual([3002, 101]);
    expect(find('thread-103')).toBeTruthy();
    await click('show-pins');
    await wait('thread-3001');
    const all = [...element.querySelectorAll<HTMLElement>('[data-thread]')].map(el => el.dataset['thread']);
    expect(new Set(all).size).toBe(all.length);
    for (let n = 0; n < 20; n++) host.phone.update(3001, n % 2 ? 'running' : 'queued');
    await wait('[data-thread="3001"] [data-state=running]');
    expect(shown()).toEqual(pins.map(pin => pin[2]));
    await click('edit-pins');
    await click('move-101');
    expect(shown().slice(0, 2)).toEqual([101, 3002]);
    await click('edit-pins');
    await click('thread-103');
    await click('pin-thread');
    expect(element.textContent).toContain('8 pins');
    await tab('threads');
    await click('Running');
    await set('search', 'Rowan');
    await wait('thread-3002');
    expect(find('ex-phone-pinned-group')).toBeNull();
    await click('thread-3002');
    await wait('composer');
    await tab('threads');
    await wait('thread-3002');
    expect(find('search')).toHaveProperty('value', 'Rowan');
    expect(find('Running')?.getAttribute('aria-pressed')).toBe('true');
    await click('All');
    await set('search', '');
    await until(() => shown()[0] === 101);
    expect(reads()).toHaveLength(1);
    await click('edit-pins');
    await click('unpin-101');
    await wait('thread-101');
    expect(shown()).not.toContain(101);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([pins[0], ...pins.slice(2)]);
  });

  it('keeps stale and mismatched targets removable, with no silent navigation or archived pin creation', async () => {
    const { host } = trial([[1, 11, 301], [1, 11, 999], [2, 11, 101], [2, 12, 3001]]);
    const { click, wait, find, element } = launch('/threads', host);
    await wait('unpin-301');
    await click('show-pins');
    expect(element.querySelectorAll('ex-phone-pinned-group [data-thread]')).toHaveLength(0);
    for (const id of [301, 999, 101, 3001]) await click('unpin-' + id);
    expect(find('ex-phone-pinned-group')).toBeNull();
    expect(document.activeElement).toBe(find('All'));
    expect(location.pathname).toBe('/threads');
    await click('[aria-label="Browse archived threads"]');
    await click('thread-301');
    await wait('.archived');
    expect(find('pin-thread')).toBeNull();
  });

  it('cancels on search, overlays in-flight events, never refreshes on ordinary updates and renews on a new scope', async () => {
    const { host, reads } = trial(pins.slice(0, 2));
    const slow = deferredReply(), stale = deferredReply();
    host.on('GET', '/threads', ({ query }) => !query.has('ids') ? undefined :
      reads().length === 1 ? stale.promise : reads().length === 2 ? slow.promise : lookup(query));
    const { set, live, wait, until, find } = launch('/threads', host);
    await live();
    await until(() => reads().length === 1);
    await set('search', 'Trail');
    await until(() => reads()[0]?.signal?.aborted);
    await set('search', '');
    await until(() => reads().length === 2);
    stale.resolve(response({ items: [], nextCursor: null }));
    host.phone.update(3002, 'queued');
    host.phone.update(101, 'archived');
    await until(() => !!find('.refresh.changed'));
    slow.resolve(lookup(reads()[1]!.query));
    await wait('[data-thread="3002"] [data-state=queued]');
    await wait('unpin-101');
    expect(find('thread-101')).toBeNull();
    expect(reads()).toHaveLength(2);
    host.phone.expire();
    await until(() => host.phone.opens > 1 && reads().length === 3);
    await wait('[data-thread="3002"] [data-state=running]');
  });

  it('keeps the directory working on an old gateway, handles denial and retries manually after reconnect', async () => {
    const { host, reads } = trial(pins.slice(0, 2));
    host.on('GET', '/threads', ({ query }) => query.has('ids') ? problem('Unknown query', 400) : undefined);
    const { element, click, wait, until, find, live } = launch('/threads', host);
    await live();
    await wait('unpin-3002');
    await wait('ex-phone-pinned-group [data-thread="101"]');
    expect(element.querySelectorAll('[data-thread="101"]')).toHaveLength(1);
    expect(element.textContent).toContain('Update Elevenex');
    await click('Running');
    await click('All');
    await wait('thread-101');
    expect(reads()).toHaveLength(1);
    host.on('GET', '/threads', ({ query }) => query.has('ids') ? problem('No', 403) : undefined);
    host.phone.expire();
    await until(() => host.phone.opens > 1 && !!find('retry-pins'));
    expect(element.textContent).toContain('denied');
    expect(find('thread-3002')).toBeNull();
    host.on('GET', '/threads', ({ query }) => query.has('ids') ? lookup(query) : undefined);
    await click('retry-pins');
    await wait('thread-3002');
    expect(reads()).toHaveLength(3);
  });

  it('coalesces restored off-page workers and cancels their pending lookup on teardown', async () => {
    const { host, reads } = trial(pins.slice(0, 3));
    const pending = deferredReply();
    host.on('GET', '/threads', ({ query }) => !query.has('ids') ? undefined :
      reads().length === 1 ? response({ items: [], nextCursor: null }) : pending.promise);
    const { live, wait, until, app } = launch('/threads', host);
    await live();
    await wait('unpin-3002');
    for (const id of [3001, 3002, 101, 3001, 3002]) host.phone.update(id, 'running');
    await until(() => reads().length === 2);
    app.destroy();
    expect(reads()[1]?.signal?.aborted).toBe(true);
    pending.resolve(lookup(reads()[1]!.query));
    expect(host.phone.sent).toEqual([]);
  });
});
