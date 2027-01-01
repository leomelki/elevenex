import assert from 'node:assert/strict';

/** Use the component preview only. All activity and failures belong to its typed phone fixture. */
export default async function* threads(capture) {
  const page = '.page:not([inert]) ';
  const key = name => page + '[data-focus="' + name + '"]';
  const wait = selector => capture.waitFor(css => !!document.querySelector(css), selector);
  const settle = async selector => {
    await wait(selector);
    await capture.motion.finish();
    await capture.waitFor(() => document.querySelectorAll('ex-phone-shell .page').length === 1);
    await capture.settle();
  };
  const reveal = async selector => {
    await wait(selector);
    await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center' }), selector);
    await capture.settle();
  };
  const click = async selector => { await reveal(selector); await capture.click(selector); };
  const tab = name => click('[data-tab="' + name + '"]');
  const search = text => capture.fill(key('search'), text);
  const back = () => click(page + '[aria-label=Back]');
  const rows = () => capture.evaluate(() => [...document.querySelectorAll('.page:not([inert]) [data-thread]')].map(el => el.dataset.thread));
  const preview = action => capture.component('ex-phone-demo', ({ fixture }, op) => {
    const trial = fixture.threads;
    if (op === 'hold') trial.hold = true;
    if (op === 'release') trial.release();
    if (op === 'update') {
      for (let id = 101; id <= 109; id++) fixture.update(id, 'running');
      fixture.update(3001, 'attention');
    }
    if (op === 'fail') trial.fail = true;
    if (op === 'ok') trial.fail = false;
    if (op === 'legacy') { trial.legacy = true; fixture.expire(); }
    if (op === 'renew') { trial.legacy = false; fixture.expire(); }
    return { opens: fixture.opens, reads: trial.requests.length, cancelled: trial.cancelled, sent: fixture.sent };
  }, action);
  const frame = async name => {
    await capture.settle();
    const layout = await capture.evaluate(() => {
      const current = document.querySelector('.page:not([inert])');
      const main = current.querySelector('main');
      const issues = [];
      for (const node of [main, current.querySelector('header'), ...current.querySelectorAll('.filters, .filters button, [data-thread], .state')]) {
        if (node.scrollWidth > node.clientWidth + 1) issues.push('Overflow ' + node.tagName + ' ' + node.className);
      }
      for (const el of current.querySelectorAll('button,input')) {
        const box = el.getBoundingClientRect();
        if (box.width && (box.width < 43.9 || box.height < 43.9)) issues.push('Small target ' + el.dataset.focus);
      }
      return { issues, top: main.scrollTop, focus: document.activeElement?.dataset.focus, screen: current.dataset.screen,
        width: innerWidth, theme: document.documentElement.dataset.theme, tabs: document.querySelectorAll('[data-tab]').length };
    });
    assert.deepEqual(layout.issues, [], name);
    assert.equal(layout.tabs, 4);
    return { name, metadata: layout, inspect: ['main', '.filters', ':focus'] };
  };

  await capture.viewport(390, 844);
  await capture.theme('light');
  await capture.reducedMotion(false);
  await capture.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await capture.evaluate(() => {
    window.history.pushState(null, '', '/phone?threads=1');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await settle(key('thread-3001'));
  await capture.waitFor(() => !document.activeViewTransition);
  await wait(key('thread-3002'));
  yield await frame('desk-waiting');
  await click(key('thread-3001'));
  await settle(key('review-request'));
  assert.equal(await capture.evaluate(() => location.pathname), '/phone/desk/threads/1319/3001');
  yield await frame('nested-request');
  await back();
  await settle(key('thread-3001'));
  await tab('threads');
  await settle(key('more-threads'));
  assert.equal((await rows()).length, 40);
  yield await frame('all-projects');
  const initial = await rows(), before = await preview('update');
  await wait(key('thread-109') + ' [data-state=running]');
  assert.deepEqual(await rows(), initial);
  assert.equal((await preview('check')).reads, before.reads);
  await click(key('refresh-threads'));
  await wait(key('thread-3001'));
  await settle(key('thread-3001'));
  yield await frame('latest');
  await search('region');
  await settle(key('thread-2000'));
  await click(key('more-threads'));
  await settle(key('thread-2079'));
  const anchor = key('thread-2061');
  await reveal(anchor);
  const top = await capture.evaluate(() => document.querySelector('.page main').scrollTop);
  assert(top > 1000);
  await capture.click(anchor);
  await settle(key('composer'));
  await capture.fill(key('composer'), 'Keep the alternate trail.');
  await back();
  await settle(anchor);
  await capture.waitFor(y => Math.abs(document.querySelector('.page main').scrollTop - y) < 2, top);
  assert.equal((await rows()).length, 80);
  assert.equal(await capture.evaluate(() => document.activeElement?.dataset.focus), 'thread-2061');
  yield await frame('back-to-page-two');

  await reveal(key('search'));
  await preview('hold');
  await search('Rowan');
  await wait(page + 'ex-phone-threads [role=status]');
  await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-phone-demo')).fixture.threads.requests.at(-1).includes('Rowan'));
  yield await frame('slow-search');
  await search('Juniper');
  await preview('release');
  await settle(key('thread-3001'));
  assert.equal((await preview('check')).cancelled, 1);
  assert.deepEqual(await rows(), ['3001']);
  await search('cedar-pass');
  await settle(key('thread-3002'));
  await capture.press('Tab');
  await capture.waitFor(() => document.activeElement?.dataset.focus === 'All');
  yield await frame('branch-keyboard');
  await capture.press('Tab');
  await capture.press('Enter');
  await settle(key('thread-3001'));
  assert.deepEqual(await rows(), ['3001']);
  await capture.reducedMotion(true);
  await capture.theme('dark');
  await capture.viewport(320, 740);
  await capture.evaluate(() => document.documentElement.style.fontSize = '32px');
  await capture.motion.finish();
  await capture.settle();
  yield await frame('unread-large-dark');
  await click(key('Running'));
  await settle(key('thread-3002'));
  assert.deepEqual(await rows(), ['3002']);
  yield await frame('running-large-dark');
  await capture.theme('light');
  yield await frame('running-large-light');
  await capture.evaluate(() => document.documentElement.style.fontSize = '');
  await capture.theme('dark');
  await search('');
  await click(key('Drafts'));
  await settle(key('thread-2061'));
  yield await frame('draft');
  await preview('fail');
  await click(key('All'));
  await settle(key('retry-threads'));
  yield await frame('retry');
  await preview('ok');
  await click(key('retry-threads'));
  await settle(key('thread-101'));
  await click(page + '[aria-label="Browse archived threads"]');
  await settle(key('thread-301'));
  yield await frame('archive');
  await click(key('thread-301'));
  await settle(page + '.archived');
  assert.equal(await capture.evaluate(() => !!document.querySelector('[data-focus=composer]')), false);
  await back();
  await settle(key('thread-301'));
  await click(page + '[aria-label="Show active threads"]');
  await settle(key('thread-101'));
  const old = await preview('legacy');
  await capture.waitFor(() => document.body.innerText.includes('current task page only'));
  await click(key('Running'));
  await settle(key('thread-103'));
  assert.equal((await preview('check')).reads, old.reads + 1);
  yield await frame('older-host');
  await preview('renew');
  await settle(key('thread-3002'));
  const info = await preview('check');
  assert.equal(info.opens, 3);
  assert.deepEqual(info.sent, []);
  yield await frame('reconnected');
}
