import assert from 'node:assert/strict';
import { installViewers } from '../../../apps/renderer/preview/phone/viewers/capture-fixture.mjs';
import { installSaves } from '../../../apps/renderer/preview/phone/viewers/save-fixture.mjs';

export default async function* phoneSave(c) {
  const page = '.page:not([inert]) ';
  const key = name => page + '[data-focus="' + name + '"]';
  const wait = selector => c.waitFor(css => !!document.querySelector(css), selector);
  const settle = async selector => {
    await wait(selector);
    await c.motion.finish();
    await c.waitFor(() => document.querySelectorAll('ex-phone-shell .page').length === 1);
    await c.settle();
  };
  const click = async name => {
    const css = key(name) + ':enabled';
    await settle(css);
    await c.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: 'nearest' }), css);
    await c.settle();
    await c.click(css);
  };
  const save = key('save-files'), review = key('review-download');
  const route = (screen, detail = {}) => c.component('ex-phone-shell', (app, value) => app.nav.open(value),
    { screen, taskId: 11, ...detail });
  const trial = () => c.component('ex-phone', phone => phone.trial.saves);
  const hidden = value => c.evaluate(hide => {
    if (hide) Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    else delete document.hidden;
    document.dispatchEvent(new window.Event('visibilitychange'));
  }, value);
  const receipt = text => c.waitFor(message => document.querySelector('ex-phone-save [role=status]')?.textContent.includes(message), text);
  const changeGeneration = () => c.component('ex-phone', phone => {
    const { browser, sockets } = phone.trial;
    browser.tabs[0].generation++;
    browser.revision++;
    sockets.at(-1).reply({ event: 'state', state: browser });
  });
  const interrupted = () => c.evaluate(() => document.querySelector('ex-phone-browser')?.innerText.includes('Save interrupted.'));
  const set = data => c.component('ex-phone', (phone, data) => { Object.assign(phone.trial.saves, data); }, data);
  const frame = async name => {
    await c.motion.finish();
    await c.settle();
    const metadata = await c.evaluate(() => {
      const controls = Array.from(document.querySelectorAll('ex-phone-download button, ex-phone-save button'));
      return { theme: document.documentElement.dataset.theme, width: innerWidth, focused: document.activeElement?.dataset.focus,
        overflow: [document.body, ...document.querySelectorAll('ex-phone-download, ex-phone-save, ex-phone-download strong'), ...controls]
          .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.localName),
        small: controls.filter(el => el.offsetHeight < 44 || el.offsetWidth < 44).length };
    });
    assert.deepEqual(metadata.overflow, []);
    assert.equal(metadata.small, 0);
    return { name, metadata, inspect: ['ex-phone-save', 'ex-phone-download', 'ex-phone-save button', 'ex-phone-download button'] };
  };
  await c.viewport(390, 844);
  await c.theme('light');
  await c.reducedMotion(false);
  await c.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await c.settle();
  await c.evaluate(() => {
    window.history.pushState(null, '', '/phone/tools/11');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await settle(page + '[data-tool=browser]');
  const png = await c.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]);
  await c.component('ex-phone', installViewers, { png, h264: '' });
  await c.component('ex-phone', installSaves);
  await route('artefacts', { id: 'retry' });
  await settle(save);
  await c.evaluate(css => document.querySelector(css).click(), save);
  assert.deepEqual((await trial()).actions, []);
  yield await frame('pinned');
  await set({ lose: true });
  await click('save-files');
  await settle(key('check-save'));
  const { report, actions } = await trial();
  assert.deepEqual(actions, ['report', 'status']);
  assert.deepEqual(report, { action: 'report', taskId: 11, artefactId: 'retry', revision: 2, requestId: report.requestId });
  yield await frame('unconfirmed');
  await set({ lose: false, status: 'claimed' });
  await click('check-save');
  await settle(key('cancel-save'));
  await click('cancel-save');
  await settle(save);
  assert.equal((await trial()).operations.length, 1);
  // Android can pause the WebView for review before the report POST returns.
  await route('artefacts', { id: 'notes', revision: 1 });
  await settle(save);
  await hidden(true);
  await click('save-files');
  assert.equal((await trial()).operations.length, 1);
  await hidden(false);
  await set({ hold: 'report', status: 'pending' });
  const beforeReport = (await trial()).actions.length;
  await click('save-files');
  await hidden(true);
  await hidden(false);
  await hidden(true);
  await c.component('ex-phone', phone => phone.trial.releaseReport());
  assert.deepEqual((await trial()).actions.slice(beforeReport), ['report']);
  await receipt('Review the file');
  await click('cancel-save');
  assert.deepEqual((await trial()).actions.slice(beforeReport), ['report']);
  await hidden(false);
  await settle(key('cancel-save'));
  assert.equal((await trial()).report.revision, 1);
  yield await frame('report-review');
  await hidden(true);
  await set({ hold: null, status: 'saved' });
  await hidden(false);
  await receipt('Saved to Files');
  assert.equal((await trial()).operations.length, 2);
  await set({ status: 'claimed' });
  await route('artefacts', { id: 'latency', revision: 3 });
  await settle(save);
  await click('save-files');
  await settle(key('cancel-save'));
  assert.equal((await trial()).report.revision, 3);
  await route('artefacts', { id: 'report' });
  await settle(page + 'article');
  assert.equal((await trial()).actions.filter(action => action === 'cancel').length, 2);
  assert.equal(await c.evaluate(css => !!document.querySelector(css), save), false);
  await route('browser');
  const tab = await c.component('ex-phone', phone => phone.trial.first);
  await click('viewer-tab-' + tab);
  await settle(review + ':enabled');
  assert.equal((await trial()).actions.includes('inspectDownload'), false);
  await c.evaluate(css => document.querySelector(css).click(), review);
  assert.equal((await trial()).actions.includes('inspectDownload'), false);
  yield await frame('ready');
  await click('review-download');
  await settle(save);
  assert.equal((await trial()).operations.length, 3);
  yield await frame('review');
  await c.theme('dark');
  await c.viewport(320, 640);
  await c.reducedMotion(true);
  await c.evaluate(() => { document.documentElement.style.fontSize = '20px'; });
  await c.press('Tab');
  await c.waitFor(css => document.activeElement.matches(css), save);
  yield await frame('narrow-keyboard');
  await set({ hold: 'status', status: 'pending' });
  await c.press('Enter');
  await settle(key('cancel-save'));
  // This read started while visible. Its pending receipt arrives under native review.
  await c.waitFor(() => !!window.ng.getComponent(document.querySelector('ex-phone')).trial.releaseStatus);
  const beforeReview = (await trial()).actions.length;
  await hidden(true);
  await set({ hold: null });
  await c.component('ex-phone', phone => phone.trial.releaseStatus());
  assert.equal((await trial()).actions.length, beforeReview);
  await receipt('Review the file');
  await hidden(false);
  await settle(key('cancel-save'));
  yield await frame('download-review');
  await set({ status: 'claimed' });
  await receipt('Waiting for Files');
  yield await frame('claimed');
  await hidden(true);
  await settle(key('cancel-save'));
  await hidden(false);
  await settle(key('cancel-save'));
  assert.equal(await c.component('ex-phone', phone => phone.trial.sockets.length), 1);
  // Retire one operation after returning, then another while still hidden.
  // Hold each cancellation through the replacement's confirmed receipt.
  await set({ holdCancel: true });
  for (const whileHidden of [false, true]) {
    if (whileHidden) {
      await set({ status: 'claimed' });
      await click('review-download');
      await click('save-files');
      await receipt('Waiting for Files');
      await hidden(true);
    }
    const before = (await trial()).actions.length;
    await changeGeneration();
    if (whileHidden) {
      // Let the replacement finish mounting under Files before showing it.
      await settle('ex-phone-download [role=status]');
      assert.equal(await interrupted(), true);
      assert.equal(await c.evaluate(() => !!document.querySelector('ex-phone-save, [data-focus=review-download]')), false);
      await hidden(false);
    }
    await settle(review + ':enabled');
    assert.equal(await interrupted(), true);
    if (whileHidden) assert.deepEqual((await trial()).actions.slice(before), ['cancel']);
    yield await frame(whileHidden ? 'returned-after-interruption' : 'interrupted');
    await click('review-download');
    await settle(save);
    assert.equal(await interrupted(), true);
    if (whileHidden) assert.deepEqual((await trial()).actions.slice(before), ['cancel', 'inspectDownload']);
    assert.equal((await trial()).actions.filter(a => a === 'saveDownload').length, whileHidden ? 3 : 1);
    assert.equal((await trial()).operations.length, whileHidden ? 6 : 4);
    await click('save-files');
    await settle(key('cancel-save'));
    assert.equal(await interrupted(), false);
    await set({ status: 'saved' });
    await receipt('Saved to Files');
    await c.component('ex-phone', phone => phone.trial.releaseCancel());
    await settle(key('leave-review'));
    assert.equal(await interrupted(), false);
    assert.equal(await c.evaluate(() => document.querySelector('ex-phone-save')?.innerText.trim()), 'Saved to Files.');
    assert.equal(await c.component('ex-phone', phone => phone.trial.sockets.length), 1);
    yield await frame(whileHidden ? 'saved-after-return' : 'saved');
    await click('leave-review');
    await c.waitFor(css => document.activeElement.matches(css), review);
  }
  await click('review-download');
  await settle(save);
  await changeGeneration();
  await settle(review);
  assert.equal(await c.evaluate(css => !!document.querySelector(css), save), false);
  await set({ origin: null, size: 0 });
  await click('review-download');
  await settle(key('leave-review'));
  assert.equal(await c.evaluate(css => !!document.querySelector(css), save), false);
  yield await frame('empty');
  await click('leave-review');
  await click('discard-download');
  await settle(key('confirm-discard'));
  yield await frame('discard-review');
  const end = await trial();
  assert.equal(end.operations.length, 7);
  assert.equal(end.actions.filter(a => a === 'saveDownload').length, 4);
  assert.equal(end.actions.filter(a => a === 'cancel').length, 4);
  assert.equal(end.actions.some(a => ['download', 'transfer', 'command'].includes(a)), false);
}
