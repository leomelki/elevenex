import assert from 'node:assert/strict';
import { interruptNextTask, supplyWork } from '../../../apps/renderer/preview/phone/work/capture-machine.mjs';

/** Use only the loopback component gallery. The machine beyond it is disposable. */
export default async function* phoneWork(capture) {
  const page = '.page:not([inert])';
  const field = name => page + ' [data-focus="' + name + '"]';
  const wait = selector => capture.waitFor(css => !!document.querySelector(css), selector);
  const settle = async () => {
    await capture.motion.finish();
    await capture.settle();
    await capture.waitFor(() => document.querySelectorAll('ex-phone-shell .page').length === 1);
  };
  const reveal = async (selector, block = 'nearest') => {
    await wait(selector);
    await settle();
    await capture.evaluate((css, block) => document.querySelector(css).scrollIntoView({ block, inline: 'nearest' }), selector, block);
    await capture.settle();
  };
  const click = async name => {
    const selector = field(name) + ':enabled';
    await reveal(selector);
    await capture.click(selector);
  };
  const fill = async (name, value) => {
    await reveal(field(name) + ':enabled', 'center');
    await capture.fill(field(name), value);
  };
  const key = async (name, key) => {
    await reveal(field(name));
    await capture.evaluate(css => document.querySelector(css).focus(), field(name));
    await capture.press(key);
  };
  const tab = id => capture.click('[data-tab="' + id + '"]');
  const resize = async (width, height) => {
    await capture.viewport(width, height);
    await capture.waitFor((width, height) => {
      const box = document.querySelector('ex-phone').getBoundingClientRect();
      return Math.abs(box.width - width) < 1 && Math.abs(box.height - height) < 1;
    }, width, height);
    await settle();
  };
  const frame = async name => {
    await settle();
    const metadata = await capture.evaluate(() => {
      const visible = document.querySelector('.page:not([inert])');
      const elements = [...visible.querySelectorAll('button,input,textarea,select')].filter(el =>
        !el.closest('[inert]') && el.getBoundingClientRect().width);
      const tiny = elements.filter(el => {
        const { width, height } = el.getBoundingClientRect();
        return width < 43.9 || height < 43.9;
      }).map(el => el.outerHTML.slice(0, 120));
      // Folds extend into gutters for focus rings. Check the real scroll
      // boundaries and every interactive target against the viewport.
      const clipped = [document.body, ...visible.querySelectorAll('main,header,footer,.ph-stack')]
        .filter(el => el.scrollWidth > el.clientWidth + 1)
        .concat(elements.filter(el => {
          const box = el.getBoundingClientRect();
          return box.left < -1 || box.right > innerWidth + 1;
        })).map(el => el.outerHTML.slice(0, 100));
      const smallFields = elements.filter(el => el.matches('input,textarea,select') && parseFloat(getComputedStyle(el).fontSize) < 16);
      const keys = elements.map(el => el.dataset.focus).filter(Boolean);
      return {
        theme: document.documentElement.dataset.theme, screen: visible.dataset.screen, width: innerWidth, height: innerHeight,
        tiny, clipped, smallFields: smallFields.length, duplicateKeys: keys.filter((key, index) => keys.indexOf(key) !== index),
        active: document.activeElement?.dataset.focus, keyboard: document.querySelector('ex-phone-shell nav').hidden,
      };
    });
    assert.deepEqual(metadata.tiny, [], 'undersized controls at ' + name);
    assert.deepEqual(metadata.clipped, [], 'overflow at ' + name);
    assert.deepEqual(metadata.duplicateKeys, [], 'duplicate focus keys at ' + name);
    assert.equal(metadata.smallFields, 0);
    return { name, metadata, inspect: [page, page + ' header', page + ' main', page + ' footer', 'ex-phone-shell nav'] };
  };

  await capture.theme('light');
  await capture.reducedMotion(false);
  await capture.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await capture.settle();
  await capture.evaluate(() => {
    window.history.pushState(null, '', '/phone/projects');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await wait(field('project-1'));
  await capture.waitFor(() => !document.activeViewTransition);
  await capture.component('ex-phone-shell', supplyWork);
  await wait(field('add-project'));
  await capture.waitFor(() => document.querySelector('.ph-empty')?.textContent.includes('first project'));
  yield await frame('empty-machine');
  await capture.cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  const point = await capture.evaluate(css => {
    const box = document.querySelector(css).getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, field('add-project'));
  await capture.cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await capture.cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await wait(field('browse-0'));
  await capture.cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await click('browse-0');
  await wait(field('pick-1'));
  yield await frame('machine-folders');
  await click('pick-0');
  await click('appearance');
  await click('hue-ocean');
  await wait(field('save-project') + ':enabled');
  yield await frame('project-appearance');
  await click('save-project');
  await wait(field('brief'));
  await capture.waitFor(() => location.search === '?project=1');
  const brief = 'Improve the payment retry delay.';
  await fill('brief', brief);
  await wait(field('start') + ':enabled');
  yield await frame('prompt-first');
  await capture.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 302 });
    window.visualViewport.dispatchEvent(new window.Event('resize'));
  });
  await capture.waitFor(() => document.querySelector('ex-phone-shell nav').hidden);
  await capture.waitFor(() => {
    const input = document.activeElement.getBoundingClientRect();
    const start = document.querySelector('ex-phone-new-work footer button').getBoundingClientRect();
    return input.top >= 0 && input.bottom <= 302 && start.bottom <= 302;
  });
  yield await frame('keyboard');
  await capture.evaluate(() => {
    delete window.visualViewport.height;
    window.visualViewport.dispatchEvent(new window.Event('resize'));
  });
  await capture.waitFor(() => !document.querySelector('ex-phone-shell nav').hidden);
  await click('task-options');
  await click('choose-existing');
  await capture.waitFor(() => document.activeElement?.dataset.focus === 'branch-search');
  await fill('branch-search', 'retry');
  await reveal(field('retry-branches'));
  yield await frame('branch-error');
  await click('retry-branches');
  await wait('[aria-label^="Local branch retry"]:disabled');
  await reveal('[aria-label="Remote branch origin/fix/retry"]', 'center');
  await capture.press('Tab');
  yield await frame('branch-results');
  await click('cancel-branch');
  await click('task-options');
  await key('mode', 'ArrowDown');
  await click('team-options');
  await fill('parallel', '3');
  await fill('assignments', '12');
  await reveal(field('role-verifier'));
  yield await frame('team-options');
  await capture.theme('dark');
  await resize(320, 568);
  await capture.motion.freeze();
  await tab('desk');
  await wait(page + '[data-screen=desk]');
  await capture.motion.seek(60);
  await tab('projects');
  await wait(field('brief'));
  await capture.motion.finish();
  await capture.motion.play();
  await wait(field('parallel'));
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, field('brief')), brief);
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, field('parallel')), '3');
  await reveal(field('parallel'), 'center');
  yield await frame('interrupted-lead-320');
  await key('mode', 'Home');
  await click('agent-options');
  await wait(field('agent'));
  await reveal(field('agent'));
  yield await frame('agent-320-dark');
  await capture.reducedMotion(true);
  await resize(760, 340);
  await reveal(field('brief'));
  yield await frame('landscape');
  await resize(390, 844);
  await click('start');
  await capture.waitFor(text => document.querySelector('ex-phone-chat .mine')?.textContent === text, brief);
  assert.equal(await capture.evaluate(() => location.pathname), '/phone/threads/29/119');
  assert.deepEqual(await capture.component('ex-phone-demo', ({ fixture }) => fixture.sent), [119]);
  yield await frame('opened-session');

  await tab('projects');
  await wait(field('brief'));
  await tab('projects');
  await click('project-1');
  await wait(field('task-15'));
  yield await frame('task-list-dark');
  await click('settings');
  await click('instructions');
  await fill('project-instructions', 'Keep existing configuration. Run the focused tests.');
  await wait(field('save-project') + ':enabled');
  yield await frame('settings-dark');
  await click('save-project');
  await capture.waitFor(() => document.querySelector('ex-phone-project-editor footer')?.textContent.includes('Project saved'));
  await click('delete-project');
  await wait(field('confirm-project') + ':disabled');
  await capture.waitFor(() => document.activeElement?.dataset.focus === 'confirm-name');
  yield await frame('named-confirmation');
  await click('cancel');
  await capture.waitFor(() => document.activeElement?.dataset.focus === 'delete-project');
  await capture.evaluate(() => window.history.back());
  await click('task-18');
  await click('setup-use-existing');
  await wait(field('confirm-setup'));
  yield await frame('existing-workspace');
  await capture.evaluate(() => window.history.back());
  await click('task-15');
  await click('edit-task');
  await fill('rename-task', 'Faster exports');
  await click('stage-waiting');
  yield await frame('task-edit');
  await click('save-task');
  await wait(field('new-session'));
  await click('new-session');
  await fill('session-name', 'Test a large report');
  yield await frame('session-draft');
  await capture.click(page + ' ex-phone-task main .ph-link');
  await click('nested-105');
  await click('older-sessions');
  await wait(field('session-708'));
  await wait(field('session-39'));
  yield await frame('nested-sessions');
  await click('manage-105');
  await click('archive-session');
  await wait(field('confirm-archive'));
  yield await frame('archive-effects');
  await click('cancel-session');
  await resize(320, 568);
  await click('close-task');
  await wait(field('confirm-close') + ':disabled');
  yield await frame('close-effects-320');
  await click('keep-changes');
  await reveal(field('confirm-close') + ':enabled');
  yield await frame('kept-workspace-320');
  await click('cancel-close');
  await capture.theme('light');
  await capture.evaluate(() => document.documentElement.style.fontSize = '20px');
  await wait(field('new-session'));
  yield await frame('task-large-text');
  await capture.evaluate(() => document.documentElement.style.removeProperty('font-size'));
  await resize(375, 750);
  await tab('projects');
  await click('new-work');
  await capture.component('ex-phone-shell', interruptNextTask);
  const second = 'Compare the offline checkout paths.';
  await fill('brief', second);
  await click('task-options');
  await click('manual');
  await capture.waitFor(() => document.querySelector('ex-phone-new-work footer button')?.textContent.includes('Prepare task'));
  yield await frame('manual-review');
  await click('start');
  const action = text => capture.waitFor(text => document.querySelector('ex-phone-new-work footer button')?.textContent.includes(text), text);
  await action('Check task');
  yield await frame('receipt-lost');
  await click('save-for-later');
  await wait(field('saved-brief-0'));
  yield await frame('unfinished-brief');
  await click('saved-brief-0');
  await click('start');
  await wait(field('saved-task'));
  await action('Check setup');
  await click('start');
  await action('Send brief');
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, field('brief')), second);
  assert.deepEqual(await capture.component('ex-phone-demo', ({ fixture }) => fixture.sent), [119]);
  yield await frame('recovered-brief');
  await click('start');
  await capture.waitFor(text => document.querySelector('ex-phone-chat .mine')?.textContent === text, second);
  assert.equal(await capture.evaluate(() => location.pathname), '/phone/threads/30/120');
  assert.deepEqual(await capture.component('ex-phone-demo', ({ fixture }) => fixture.sent), [119, 120]);
  yield await frame('recovered-conversation');
}
