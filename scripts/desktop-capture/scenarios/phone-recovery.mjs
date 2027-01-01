import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { Capture } from '../driver.mjs';
import { connectFixture, connectSamples } from '../../../apps/renderer/preview/phone/connect-fixture.mjs';

const require = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url));
const { BrowserWindow } = require('electron');

async function until(test) {
  for (let n = 0; n < 200; n++) {
    if (test()) return;
    await delay(25);
  }
  throw Error('Missing device receipt or lease retirement');
}

export default async function* recovery(capture) {
  await capture.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await capture.evaluate(() => {
    window.history.pushState(null, '', '/phone');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await capture.waitFor(() => document.querySelector('ex-phone-demo [data-focus=lead-12]'));
  const fixture = await connectFixture(await capture.component('ex-phone-demo', connectSamples));
  const { state } = fixture;
  state.failLoad = false;
  const phone = new BrowserWindow({ show: false, frame: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'phone-' + randomUUID(),
  } });
  const page = phone.webContents;
  page.setUserAgent(page.getUserAgent() + ' ElevenexPhone/1 ElevenexConnect/1');
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('will-navigate', event => event.preventDefault());
  const original = { ...capture };
  const driver = new Capture(phone, capture.nativeTheme, capture.options, capture.connection.report);
  Object.assign(capture, driver);
  const wait = async selector => {
    await capture.waitFor(css => document.querySelector(css), selector);
    await capture.motion.finish();
    await capture.waitFor(() => document.querySelectorAll('.page').length === 1);
    await capture.settle();
  };
  const click = async selector => {
    await wait(selector);
    await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center' }), selector);
    await capture.settle();
    await capture.click(selector);
  };
  const value = (selector, text) => capture.waitFor((css, expected) => document.querySelector(css)?.value === expected, selector, text);
  const frame = async name => {
    assert.deepEqual(state.failures, []);
    assert.equal(await capture.evaluate(() => location.pathname === '/phone/' && !location.search && !location.hash &&
      !window.localStorage.length && !window.sessionStorage.length && !window.elevenex &&
      Array.from(document.querySelectorAll('ex-phone, main, header, .notice')).every(el => el.scrollWidth <= el.clientWidth + 1)), true);
    return { name, inspect: ['main', 'header', 'textarea', ':focus', '[role=alert]', 'nav'] };
  };
  const brief = 'Keep the payment key stable across retries.';
  const reply = 'Please check the declined card case too.';
  const source = 'export const attempts = 4;';
  const stored = text => Object.values(state.snapshot.values).some(raw => raw.includes(text));
  const editor = '[data-focus=editor]', field = '[data-focus=brief]', message = '[data-focus=message]';
  try {
    const loading = fixture.open(page);
    await capture.initialize();
    await capture.viewport(390, 844);
    await capture.theme('light');
    await loading;
    await click('[data-focus=review-11], [data-focus=goal-11]');
    await click('[data-focus=tab-Replies]');
    await wait(message);
    await capture.fill(message, reply);
    await click('[data-tab=projects]');
    await click('[data-focus=new-work]');
    await wait('[data-focus=task-options]');
    await capture.fill(field, brief);
    await click('[data-tab=tools]');
    await click('[data-focus=choose-11]');
    await click('[data-tool=files]');
    await click('[data-focus="entry-retry.ts"]');
    await click('[data-focus=edit]');
    await wait(editor);
    await until(() => stored(brief) && stored(reply) &&
      JSON.parse(state.snapshot.values['elevenex.phone.v1.studio.navigation']).tab === 'tools');
    state.failReceipt = true;
    await capture.fill(editor, source);
    await until(() => [brief, reply, source].every(stored));
    await wait('.notice[role=alert] button');
    await value(editor, source);
    yield await frame('missing-receipt');
    await click('.notice[role=alert] button');
    await capture.waitFor(() => !document.querySelector('.notice'));
    assert.equal(state.saves, 0);
    await page.loadURL('data:text/html,' + encodeURIComponent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">'));
    await until(() => state.closes === 1);
    state.disk = 'export const attempts = 2;';
    state.version++;
    await fixture.open(page);
    await wait('[data-focus=compare]');
    await value(editor, source);
    assert.equal(state.saves, 0);
    await wait('[data-focus=save]:disabled');
    yield await frame('recovered-editor');
    await capture.theme('dark');
    await capture.viewport(320, 660);
    await capture.reducedMotion(true);
    await click('[data-focus=compare]');
    await wait('[data-confirm]:focus');
    yield await frame('compare-narrow');
    await click('[data-focus=keep-draft]');
    await wait('[data-focus=save]:enabled');
    assert.equal(state.saves, 0);
    await click('[data-focus=save]');
    await until(() => state.saves === 1 && !stored(source));
    assert.equal(state.disk, source);
    await click('[data-tab=projects]');
    await wait('[data-focus=review-brief]');
    await value(field, brief);
    await wait('[data-focus=start]:disabled');
    yield await frame('review-brief');
    await capture.viewport(390, 844);
    await capture.theme('light');
    await click('[data-tab=desk]');
    await click('[data-focus=tab-Replies]');
    await wait(message);
    await value(message, reply);
    await click(message);
    await capture.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 395 });
      window.visualViewport.dispatchEvent(new window.Event('resize'));
    });
    await wait('ex-phone.keyboard nav[hidden]');
    await capture.waitFor(() => document.activeElement?.tagName === 'TEXTAREA' && document.activeElement.getBoundingClientRect().bottom <= 395);
    yield await frame('reply-keyboard');
    assert.equal(state.launches, 2);
    assert.equal(state.saves, 1);
    assert.ok(stored(reply) && stored(brief));
    assert.deepEqual(state.failures, []);
  } finally {
    Object.assign(capture, original);
    driver.dispose();
    phone.destroy();
    fixture.close();
  }
}
