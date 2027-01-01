import { afterEach, describe, expect, it } from 'vitest';
import { WorkFixture, response } from '../../../../preview/phone/work/work-fixture';
import { launch, resetPhone } from '../../../../preview/phone/work/work-test';

function machine() {
  const host = new WorkFixture();
  host.phone.manyThreads();
  return host;
}

describe('machine-wide phone threads', () => {
  afterEach(resetPhone);

  it('paginates through hundreds of conversations with one bounded window and no task or history fan-out', async () => {
    const { host, wait, until, click, element } = launch('/threads', machine());
    await wait('more-threads');
    const seen = new Set<string>();
    for (let page = 1; page <= 9; page++) {
      if (page > 1) await click('more-threads');
      await until(() => host.phone.threads.requests.length === page && !element.querySelector('ex-phone-threads [role=status]'));
      const rows = [...element.querySelectorAll<HTMLElement>('[data-thread]')];
      expect(rows.length).toBeLessThanOrEqual(200);
      for (const row of rows) seen.add(row.dataset['thread']!);
    }
    expect(seen.size).toBe(341);
    expect(seen.has('3001')).toBe(true);
    expect(host.calls.filter(call => call.path === '/tasks')).toHaveLength(1);
    expect(host.calls.some(call => call.path.includes('/sessions/'))).toBe(false);
  });

  it('coalesces a burst of new, off-page requests on Desk', async () => {
    const { host, live, wait } = launch('/desk', machine());
    await live();
    await wait('thread-3002');
    for (let id = 2070; id <= 2073; id++) host.phone.update(id, 'attention');
    await wait('thread-2073');
    await wait('thread-2070');
    expect(host.phone.threads.requests.filter(query => query.includes('view=attention'))).toHaveLength(2);
  });

  it('finds an off-page child from Desk and opens the exact waiting request without answering', async () => {
    const { host, wait, click, find } = launch('/desk', machine());
    expect((await wait('thread-3001')).textContent).toContain('Juniper');
    expect((await wait('thread-3002')).textContent).toContain('Rowan');
    expect(host.calls.filter(call => call.path.includes('/chat'))).toHaveLength(0);
    expect(host.calls.filter(call => call.path === '/tasks')).toHaveLength(1);
    await click('thread-3001');
    await wait('review-request');
    expect(location.pathname).toBe('/desk/threads/1319/3001');
    expect(find('ex-phone-chat h1')?.textContent).toBe('Juniper');
    expect(host.phone.sent).toEqual([]);
  });

  it('follows long cursors through an empty scan and cancels superseded queries and pages', async () => {
    const { host, wait, click, set, find, until, tab, element } = launch('/threads', machine());
    const trial = host.phone.threads;
    await wait('more-threads');
    expect(element.querySelectorAll('[data-thread]')).toHaveLength(40);
    await click('more-threads');
    await until(() => element.querySelectorAll('[data-thread]').length === 80);
    trial.hold = true;
    await click('more-threads');
    await until(() => trial.requests.length === 3);
    await set('search', 'Juniper');
    await until(() => trial.cancelled === 1 && trial.requests.length === 4);
    await set('search', 'cedar-pass');
    await until(() => trial.cancelled === 2);
    trial.release();
    await wait('thread-3001');
    expect(find('thread-3002')?.textContent).toContain('Orbit');
    expect(trial.requests.at(-1)).toContain('cursor=0.');
    await click('Unread');
    await wait('thread-3001');
    expect(find('thread-3002')).toBeNull();
    await click('Running');
    await wait('thread-3002');
    expect(find('thread-3001')).toBeNull();
    await click('thread-3002');
    await wait('composer');
    await tab('threads');
    await wait('thread-3002');
    expect(find('search')).toHaveProperty('value', 'cedar-pass');
    expect(find('Running')?.getAttribute('aria-pressed')).toBe('true');
    expect(host.calls.some(call => call.path === '/task-search')).toBe(false);
  });

  it('keeps stream updates over late pages, leaves order alone until refresh and retries in place', async () => {
    const { host, wait, click, find, until, live, element } = launch('/threads', machine());
    const trial = host.phone.threads;
    await live();
    await wait('thread-101');
    const order = () => [...element.querySelectorAll<HTMLElement>('[data-thread]')].map(row => row.dataset['thread']);
    const initial = order();
    trial.hold = true;
    await click('more-threads');
    await until(() => trial.requests.length === 2);
    for (let id = 101; id <= 110; id++) host.phone.update(id, 'running');
    host.phone.update(2040, 'attention');
    await wait('[data-thread="110"] [data-state=running]');
    trial.release();
    await wait('[data-thread="2040"] [data-state=attention]');
    expect(order().slice(0, 40)).toEqual(initial);
    expect(trial.requests).toHaveLength(2);
    trial.fail = true;
    await click('more-threads');
    await wait('retry-threads');
    expect(order()).toHaveLength(80);
    trial.fail = false;
    await click('retry-threads');
    await until(() => order().length === 120);
    expect(trial.requests[2]).toBe(trial.requests[3]);
    await click('refresh-threads');
    await until(() => order().length === 40);
    expect(find('thread-2040')).toBeTruthy();
    expect(new Set(order()).size).toBe(40);
  });

  it('probes once per scope on a 404 and recovers full search after reconnect', async () => {
    const host = machine();
    host.phone.threads.legacy = true;
    const { live, wait, tab, click, set, element, until } = launch('/desk', host);
    await live();
    await wait('thread-103');
    await tab('threads');
    await wait('thread-101');
    expect(element.textContent).toContain('current task page only');
    await click('Running');
    await wait('thread-103');
    await set('search', 'Juniper');
    await wait('.ph-empty');
    await click('Unread');
    expect(host.phone.threads.requests).toHaveLength(1);
    host.phone.threads.legacy = false;
    host.phone.expire();
    await until(() => host.phone.opens > 1);
    await wait('thread-3001');
    expect(element.textContent).not.toContain('current task page only');
  });

  it('keeps restored drafts local, including targets outside the task page, and opens archives read-only', async () => {
    localStorage.setItem('elevenex.phone.v1.phone-preview.drafts', JSON.stringify([
      { target: { taskId: 1319, sessionId: 3002 }, draft: { text: 'Private note' } },
    ]));
    const { host, wait, click, set, tab, find } = launch('/threads', machine());
    await wait('thread-101');
    await click('Drafts');
    await set('search', 'private');
    await click('draft-3002');
    await wait('composer');
    expect(find('composer')).toHaveProperty('value', 'Private note');
    expect(host.phone.threads.requests.some(query => query.includes('private'))).toBe(false);
    await tab('threads');
    await set('search', '');
    await click('[aria-label="Browse archived threads"]');
    await click('thread-301');
    await wait('.archived');
    expect(find('composer')).toBeNull();
    expect(host.phone.sent).toEqual([]);
  });

  it('refuses mismatched metadata and stale targets instead of selecting another conversation', async () => {
    const host = machine();
    host.on('GET', '/threads', async ({ original }) => {
      const { items }: { items: { session: unknown }[] } = await (await original()).json();
      return response({ items: [{ session: items[0]!.session, task: { id: 42, name: 'Other',
        projectId: 1, projectName: 'Atlas', branchName: 'other' } }], nextCursor: null });
    });
    const { wait, click, find } = launch('/threads', host);
    await wait('retry-threads');
    expect(find('[data-thread]')).toBeNull();
    host.on('GET', '/threads', () => undefined);
    await click('retry-threads');
    await click('Unread');
    await wait('thread-3001');
    host.on('GET', '/tasks', ({ query }) => query.get('session') === '3001'
      ? response({ items: [], nextCursor: null, earlier: false, state: 'active', changes: 'preview:0' }) : undefined);
    await click('thread-3001');
    await wait('ex-phone-chat [role=alert]');
    expect(find('composer')).toBeNull();
    expect(host.phone.sent).toEqual([]);
  });
});
