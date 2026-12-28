import { onLinux } from './engine.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Browsers } from '../src/browsers.js';
import { site } from './engine.js';

test('an unattended browser closes, sooner when it is empty, and never while somebody is asked', async () => {
  const data = await mkdtemp(join(tmpdir(), 'elevenex-host-')), { url, server } = await site('<title>Shop</title>');
  const open = new Set<number>();
  const browsers = new Browsers({ data, ownPorts: [], ...onLinux }, {
    conversation: () => Promise.resolve(true),
    open: (task, now) => { if (now) open.add(task); else open.delete(task); },
    requests: () => undefined,
  }, { empty: 100, unattended: 1500 });
  const run = (code: string) => browsers.with(7, async browser => { await browser.start(); return browser.run(1, code, 10_000, new AbortController().signal); });
  try {
    await browsers.with(8, browser => browser.state());
    assert.equal((await run(`state.page = await context.newPage(); await state.page.goto('${url}')`)).error, undefined);
    await delay(500);
    assert.deepEqual([...open], [7]);
    await delay(1600);
    assert.equal(open.size, 0);
    // Its tab is there again, and the page with it.
    const again = await run('const [tab] = await browser.tabs.list(); return await (await browser.page(tab.id)).title()');
    assert.equal(again.value, 'Shop');

    await run('await human.requestAction(await browser.page((await browser.tabs.list())[0].id), { message: "Look" })');
    await delay(2000);
    assert.deepEqual([...open], [7]);
    await browsers.close(7);
    assert.equal(open.size, 0);
    assert.ok(existsSync(join(data, 'tasks/7/profile/Default')) && !existsSync(join(data, 'tasks/7/profile/Default/Cache')));
  } finally {
    await browsers.closeAll();
    server.close();
    await rm(data, { recursive: true, force: true, maxRetries: 10 });
  }
});
