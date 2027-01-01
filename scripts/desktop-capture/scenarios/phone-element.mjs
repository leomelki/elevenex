import assert from 'node:assert/strict';
import { installViewers } from '../../../apps/renderer/preview/phone/viewers/capture-fixture.mjs';
import { media } from '../../../apps/renderer/preview/phone/viewers/media.mjs';

export default async function* phoneElement(c) {
  const page = '.page:not([inert]) ';
  const wait = selector => c.waitFor(css => !!document.querySelector(css), page + selector);
  const click = async selector => {
    await wait(selector + ':enabled');
    await c.motion.finish();
    await c.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'nearest' }), page + selector);
    await c.settle();
    await c.click(page + selector);
  };
  const frame = async (name, finish = true) => {
    if (finish) await c.motion.finish();
    await c.settle();
    const metadata = await c.evaluate(page => {
      const current = document.querySelector(page);
      const visible = selector => [...current.querySelectorAll(selector)].filter(el =>
        !el.closest('[inert]') && el.checkVisibility() && el.getBoundingClientRect().width);
      const clipped = [document.body, ...visible('main, .detail, ex-phone-region, .local, .toolbar, .meta')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.localName + '.' + el.className);
      const tiny = visible('button,input,textarea').filter(el => el.offsetHeight < 44 || el.offsetWidth < 44)
        .map(el => el.getAttribute('aria-label') ?? el.textContent);
      return { clipped, tiny, width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme,
        focus: document.activeElement?.getAttribute('aria-label') ?? document.activeElement.localName };
    }, page);
    assert.deepEqual(metadata.clipped, [], name);
    assert.deepEqual(metadata.tiny, [], name);
    return { name, metadata, inspect: [page + 'main', page + 'button', page + 'img', page + 'input', page + 'textarea'] };
  };
  const field = '[data-focus=composer]';
  const trigger = '[data-focus=pick-region]';
  const crop = 'ex-phone-region .paper';
  const review = 'ex-phone-region .ph-button';
  const thread = 'ex-phone-thread-choice .ph-line';
  const draft = 'Check this payment button.';
  await c.viewport(390, 844);
  await c.theme('light');
  await c.reducedMotion(false);
  await c.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await c.settle();
  await c.evaluate(() => {
    window.history.pushState(null, '', '/phone/threads/11/101');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await wait(field);
  await c.component('ex-phone', installViewers, await media());
  await c.component('ex-phone', phone => {
    const { trial, connection } = phone;
    trial.uploads = [];
    trial.actions = [];
    connection.api.sessionChatUpload = async (scope, { taskId, sessionId, name, size, id, data }) => {
      if (scope !== trial.browser.scopeId || taskId !== 11 || sessionId !== 101 || size > 750000) throw Error('Wrong upload');
      trial.uploads.push({ name, jpeg: data.startsWith('/9j/'), sessionId });
      return { ok: true, value: { id, offset: size, path: 'pending/' + name } };
    };
    connection.api.sessionChatCommand = async (_, input) => {
      trial.actions.push(input.action.type);
      return { ok: true, value: { accepted: true } };
    };
  });
  await c.fill(page + field, draft);
  await c.evaluate(css => {
    const event = new window.DataTransfer();
    event.items.add(new window.File(['notes'], 'notes.txt', { type: 'text/plain' }));
    document.querySelector(css).dispatchEvent(new window.ClipboardEvent('paste', { clipboardData: event, bubbles: true }));
  }, page + field);
  await wait('[aria-label="Send message"]:enabled');
  await click('[aria-label="Task tools"]');
  await click('[data-tool=browser]');
  const tab = await c.component('ex-phone', phone => phone.trial.first);
  await click('[data-focus="viewer-tab-' + tab + '"]');
  await wait(trigger + ':enabled');
  yield await frame('live');
  await click(trigger);
  await wait(crop);
  await c.motion.finish();
  const points = await c.evaluate(css => {
    const { x, y, width } = document.querySelector(css).getBoundingClientRect();
    return [.06, .94].map((p, index) => ({ x: Math.round(x + width * p), y: Math.round(y + width * (index ? 1.18 : .92)) }));
  }, page + crop);
  await c.cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  for (const [type, touchPoints] of [['touchStart', [points[0]]], ['touchMove', [points[1]]], ['touchEnd', []]]) {
    await c.cdp('Input.dispatchTouchEvent', { type, touchPoints });
  }
  await c.cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await wait(review + ':enabled');
  yield await frame('touch-selection');
  await click(review);
  await wait(thread);
  assert.equal(await c.evaluate(css => document.querySelectorAll(css).length, page + thread), 2);
  yield await frame('same-task');
  await c.fill(page + 'ex-phone-thread-choice input', 'retry');
  await c.waitFor(css => document.querySelectorAll(css).length === 1 && document.querySelector(css).textContent.includes('#101'), page + thread);
  await click(thread);
  const add = 'ex-phone-chat-incoming .ph-button';
  await wait(add + ':enabled');
  assert.equal(await c.component('ex-phone', phone => phone.trial.uploads.length), 1);
  yield await frame('draft-review');
  await click(add);
  await wait('[aria-label="Send message"]:enabled');
  assert.equal(await c.evaluate(css => document.querySelector(css).value, page + field), draft);
  await click('[aria-label="Add context"]');
  const remove = '[aria-label="Remove Browser selection.jpg"]';
  await wait(remove);
  yield await frame('removable');
  await click(remove);
  await wait('[aria-label="Remove notes.txt"]');
  await click('[aria-label="Back to conversation"]');
  await click('header [aria-label="Back"]');
  await wait('[data-focus="viewer-tab-' + tab + '"]');
  await c.theme('dark');
  await c.viewport(320, 640);
  await c.evaluate(() => { document.documentElement.style.fontSize = '20px'; });
  await click('[data-focus="viewer-tab-' + tab + '"]');
  await wait(trigger + ':enabled');
  yield await frame('narrow');
  await c.motion.freeze();
  await c.click(page + trigger);
  await wait(crop);
  await c.motion.seek(65);
  yield await frame('interrupted', false);
  await c.press('Escape');
  await c.motion.finish();
  await c.motion.play();
  await c.waitFor(css => document.activeElement.matches(css), trigger);
  await c.reducedMotion(true);
  await c.press('Enter');
  await wait(crop);
  for (let i = 0; i < 10; i++) await c.press('ArrowLeft');
  await wait(review + ':enabled');
  yield await frame('keyboard');
  await click(review);
  await wait(thread);
  yield await frame('reduced');
  await click(thread + ':first-child');
  await wait(add + ':enabled');
  yield await frame('narrow-draft');
  await click('ex-phone-chat-incoming .ph-link');
  await wait('ex-phone-page:not([inert]) ' + field);
  await click('[aria-label="Add context"]');
  await wait('[aria-label="Remove notes.txt"]');
  assert.equal(await c.evaluate(css => !!document.querySelector(css), remove), false);
  const result = await c.component('ex-phone', ({ trial }) => ({ actions: trial.actions, uploads: trial.uploads,
    controls: trial.sockets.flatMap(socket => socket.messages.filter(event => ['input', 'command'].includes(event.method))) }));
  assert.deepEqual(result, { actions: [], controls: [], uploads: [
    { name: 'notes.txt', jpeg: false, sessionId: 101 }, { name: 'Browser selection.jpg', jpeg: true, sessionId: 101 },
  ] });
  assert.equal(await c.evaluate(() => /blob:|Browser selection|localhost:3000|data:image/.test(JSON.stringify([window.history.state, window.localStorage]))), false);
}
