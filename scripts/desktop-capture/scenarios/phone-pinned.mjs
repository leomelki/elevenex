import assert from 'node:assert/strict';
import { pinnedFixture } from '../../../apps/renderer/preview/phone/pinned/capture-fixture.mjs';

export default async function* pinned(capture) {
  const page = '.page:not([inert]) ';
  const key = name => page + '[data-focus="' + name + '"]';
  const pin = key('pin-thread');
  const group = page + 'ex-phone-pinned-group';
  const fixture = action => capture.component('ex-phone-demo', pinnedFixture, action);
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
  const back = () => click(page + '[aria-label=Back]');
  const rows = () => capture.evaluate(css => [...document.querySelectorAll(css + ' ex-fold:not([inert]) [data-thread]')]
    .map(el => el.dataset.thread), group);
  const frame = async name => {
    await capture.settle();
    const info = await capture.evaluate(() => {
      const current = document.querySelector('.page:not([inert])');
      const issues = [];
      for (const el of current.querySelectorAll('main,header,.heading,.controls,[data-thread],.state,[data-focus=pin-thread],.filters button')) {
        if (el.scrollWidth > el.clientWidth + 1) issues.push('Overflow ' + el.className);
      }
      for (const el of current.querySelectorAll('button,input')) {
        const box = el.getBoundingClientRect();
        if (box.width && (box.width < 43.9 || box.height < 43.9)) issues.push('Small target ' + el.dataset.focus);
      }
      const ids = [...current.querySelectorAll('[data-thread]')].map(el => el.dataset.thread);
      return { issues, duplicates: ids.length - new Set(ids).size, top: current.querySelector('main').scrollTop,
        width: innerWidth, theme: document.documentElement.dataset.theme, tabs: document.querySelectorAll('[data-tab]').length,
        focus: document.activeElement?.dataset.focus, screen: current.dataset.screen };
    });
    assert.deepEqual(info.issues, [], name + ': ' + JSON.stringify(info.issues));
    assert.equal(info.duplicates, 0);
    assert.equal(info.tabs, 4);
    return { name, metadata: info, inspect: ['main', 'header', ':focus', 'ex-phone-pinned-group'] };
  };
  await capture.viewport(390, 844);
  await capture.theme('light');
  await capture.reducedMotion(false);
  await capture.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await capture.evaluate(() => {
    window.history.pushState(null, '', '/phone?threads=1');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await settle(key('thread-3002'));
  await capture.waitFor(() => !document.activeViewTransition);
  await fixture('install');
  await tab('threads');
  await settle(key('more-threads'));
  assert.equal(await capture.evaluate(css => !!document.querySelector(css), group), false);
  yield await frame('no-pins');
  await tab('desk');
  await settle(key('thread-3002'));
  await click(key('thread-3002'));
  await settle(pin + ':enabled');
  await capture.press('Tab', 8);
  await capture.press('Tab', 8);
  await capture.waitFor(() => document.activeElement?.dataset.focus === 'pin-thread');
  yield await frame('keyboard-pin');
  await capture.press('Enter');
  await wait(pin + '[aria-label="Unpin conversation"]');
  await capture.fill(key('composer'), 'Keep the alternate trail.');
  await tab('threads');
  await settle(key('thread-3002') + ' .draft');
  assert.deepEqual(await rows(), ['3002']);
  yield await frame('off-page-worker');
  await click(key('thread-3002'));
  await settle(key('composer'));
  assert.equal(await capture.evaluate(() => location.pathname), '/phone/threads/1319/3002');
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, key('composer')), 'Keep the alternate trail.');
  await tab('threads');
  await settle(key('thread-3002'));
  for (const id of [101, 104, 105, 106, 107, 108, 115]) {
    const thread = key('thread-' + id);
    await click(thread);
    await settle(pin + ':enabled');
    if (id === 115) {
      await capture.viewport(320, 740);
      await capture.theme('dark');
      await capture.evaluate(() => document.documentElement.style.fontSize = '24px');
      yield await frame('long-title-pin');
    }
    await capture.click(pin);
    await wait(pin + '[aria-label="Unpin conversation"]');
    if (id === 115) {
      yield await frame('long-title-unpin');
      await capture.evaluate(() => document.documentElement.style.fontSize = '');
      await capture.viewport(390, 844);
    }
    await back();
    await settle(key('thread-3002'));
  }
  await reveal(key('search'));
  assert.deepEqual(await rows(), ['3002', '101']);
  const before = await fixture('busy');
  await wait(key('thread-3002') + ' [data-state=attention]');
  assert.deepEqual((await fixture('check')).lookups, before.lookups);
  yield await frame('eight-compact-busy');
  await capture.motion.freeze();
  await click(key('show-pins'));
  await wait(key('thread-115'));
  await capture.motion.seek(80);
  yield { name: 'expanding', inspect: ['ex-phone-pinned-group', ':focus'] };
  await capture.click(key('show-pins'));
  await capture.motion.finish();
  await capture.motion.play();
  assert.deepEqual(await rows(), ['3002', '101']);
  await click(key('show-pins'));
  await settle(key('thread-115'));
  assert.equal((await rows()).length, 8);
  yield await frame('expanded');
  await click(key('edit-pins'));
  await click(key('move-101'));
  await settle(key('move-3002'));
  assert.deepEqual((await rows()).slice(0, 2), ['101', '3002']);
  yield await frame('ordered');
  await click(key('edit-pins'));
  const anchor = key('thread-108');
  await reveal(anchor);
  const top = await capture.evaluate(() => document.querySelector('.page main').scrollTop);
  await capture.click(anchor);
  await settle(pin);
  await tab('threads');
  await settle(anchor);
  await capture.waitFor(y => Math.abs(document.querySelector('.page main').scrollTop - y) < 2, top);
  assert.equal(await capture.evaluate(() => document.activeElement?.dataset.focus), 'thread-108');
  yield await frame('restored-position');
  await click(key('show-pins'));
  await settle(key('thread-103'));
  await click(key('thread-103'));
  await settle(pin);
  await capture.click(pin);
  await wait(page + '.pin-notice');
  yield await frame('limit');
  await tab('threads');
  await settle(key('thread-3002'));
  await fixture('legacy');
  await capture.waitFor(() => document.body.innerText.includes('Update Elevenex'));
  await reveal(key('search'));
  yield await frame('old-machine');
  await fixture('renew');
  await settle(group + ' [data-thread="3002"] .draft');
  await wait(group + ' [data-state=attention]');
  await fixture('offline');
  await wait('.notice button');
  await wait(key('unpin-3002'));
  assert.deepEqual(await rows(), []);
  yield await frame('network-change');
  await fixture('online');
  if (await capture.evaluate(() => !!document.querySelector('.notice button'))) await capture.click('.notice button');
  await settle(group + ' [data-thread="3002"] [data-state=queued] .draft');
  const restored = await fixture('check');
  assert.equal(restored.lookups.at(-1), '101.3002.104.105.106.107.108.115');
  assert.deepEqual(restored.sent, []);
  await capture.reducedMotion(true);
  await capture.viewport(320, 740);
  await capture.evaluate(() => document.documentElement.style.fontSize = '32px');
  await reveal(key('show-pins'));
  yield await frame('restored-large-dark');
  await capture.theme('light');
  await click(key('show-pins'));
  await wait(key('thread-115'));
  yield await frame('large-light-reduced');
  await fixture('archive');
  await reveal(key('unpin-3002'));
  yield await frame('stale-worker');
  await capture.click(key('unpin-3002'));
  await settle(key('edit-pins'));
  assert.equal((await rows()).length, 7);
  assert.equal(await capture.evaluate(() => document.activeElement?.dataset.focus), 'edit-pins');
  yield await frame('removal-focus');
}
