import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { Capture } from '../driver.mjs';
import { connectFixture, connectSamples } from '../../../apps/renderer/preview/phone/connect-fixture.mjs';

const require = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url));
const { BrowserWindow } = require('electron');

async function until(test, label, timeout = 5000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (test()) return;
    await delay(25);
  }
  throw Error('Timed out waiting for ' + label);
}

/** Use the gallery only for data, then capture the built entry in a private window with no preload. */
export default async function* connect(capture) {
  await capture.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await capture.settle();
  await capture.evaluate(() => {
    window.history.pushState(null, '', '/phone');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await capture.waitFor(() => document.querySelector('ex-phone-demo [data-focus=lead-12]'));
  const samples = await capture.component('ex-phone-demo', connectSamples);
  // Keep the gallery's other lead, but start thread 101 as ordinary work.
  const roster = samples.leads;
  const ordinary = { ...roster, items: roster.items.filter(card => card.task !== 11) };
  samples.leads = ordinary;
  const fixture = await connectFixture(samples);
  const { state, origin } = fixture;
  const phone = new BrowserWindow({ show: false, frame: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'phone-' + randomUUID(),
  } });
  const page = phone.webContents;
  page.setUserAgent(page.getUserAgent() + ' ElevenexPhone/1 ElevenexConnect/1');
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  let returns = 0;
  page.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (url === origin + '/phone/machines') returns++;
    else state.failures.push('Unexpected document navigation');
  });
  const original = { ...capture };
  const privateCapture = new Capture(phone, capture.nativeTheme, capture.options, capture.connection.report);
  // The runner checkpoints the driver passed to this generator. Retain the same
  // report and restore the gallery driver before the runner disposes it.
  Object.assign(capture, privateCapture);
  const wait = selector => capture.waitFor(css => document.querySelector(css), selector);
  const click = async selector => {
    await wait(selector);
    await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center' }), selector);
    await capture.settle();
    await capture.click(selector);
  };
  const screen = async selector => {
    await wait('.page:not([inert]) ' + selector);
    await capture.motion.finish();
    await capture.waitFor(() => document.querySelectorAll('.page').length === 1);
    await capture.settle();
  };
  const frame = async name => {
    const issues = await capture.evaluate(() => {
      const bad = [];
      if (window.elevenex || document.cookie || document.querySelector('meta[name=elevenex-connect],ex-phone-pairing')) bad.push('boundary');
      if (location.pathname !== '/phone/' || location.search || location.hash) bad.push('mount');
      if (window.localStorage.length || window.sessionStorage.length) bad.push('web storage');
      if (/127\.0\.0\.1|eight digits|pair this|pairing|this link doesn’t|https?:\/\/|PEM|SSH/i.test(document.body.innerText)) bad.push('copy');
      if (document.documentElement.dataset.theme !== (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) bad.push('theme');
      for (const el of document.querySelectorAll('ex-phone,main,header,.notice')) {
        if (el.scrollWidth > el.clientWidth + 1) bad.push('overflow ' + el.tagName);
      }
      for (const el of document.querySelectorAll('header:not(.detail) h1, .island .ph-clip, [data-tab]')) {
        if (el.scrollWidth > el.clientWidth + 1) bad.push('clipped ' + el.textContent);
      }
      for (const tab of document.querySelectorAll('nav:not([hidden]) [data-tab]')) {
        const bounds = tab.getBoundingClientRect();
        const label = tab.querySelector('span').getBoundingClientRect();
        if (bounds.width < 44 || bounds.height < 44 || label.left < bounds.left + 2 || label.right > bounds.right - 2 ||
            label.height > parseFloat(getComputedStyle(tab).lineHeight) + 1) bad.push('tab ' + tab.dataset.tab);
      }
      return bad;
    });
    assert.deepEqual([...issues, ...state.failures], [], name);
    return { name, inspect: ['ex-phone', 'main', '.notice', 'textarea', 'nav', ':focus'] };
  };
  const field = 'ex-phone-chat textarea', draft = 'Check the retry delay before merging.';
  const renew = () => capture.evaluate(() => {
    window.dispatchEvent(new window.PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }));
  });
  const resumed = async scope => {
    await until(() => state.chatScope === scope && state.leadScope === scope, 'chat and ownership on ' + scope);
    await capture.waitFor(text => !document.querySelector('.notice') && document.querySelector('textarea')?.value === text, draft);
    assert.equal(await capture.evaluate(() => window.navigator.onLine), false);
  };
  const ownership = Promise.withResolvers();
  try {
    const loading = fixture.open(page);
    await capture.initialize();
    await capture.viewport(390, 844);
    await capture.theme('light');
    await loading;
    // Chromium's connectivity hint is independent of the actual loopback transport.
    await capture.cdp('Network.overrideNetworkState', {
      offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });
    await wait('ex-phone-connect button');
    assert.equal(await capture.evaluate(() => window.navigator.onLine), false);
    assert.equal(state.opens, 0);
    await capture.press('Tab');
    await capture.waitFor(() => document.activeElement?.textContent === 'Try again');
    yield await frame('restore-retry');
    await capture.press('Enter');
    await screen('[data-focus=lead-12]');
    yield await frame('desk');
    await click('[data-tab=threads]');
    await screen('[data-thread="101"]');
    await click('[data-thread="101"]');
    await screen(field);
    await capture.waitFor(() => document.body.innerText.includes('34 tests passed'));
    await capture.fill(field, draft);
    await capture.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 395 });
      window.visualViewport.dispatchEvent(new window.Event('resize'));
    });
    await wait('ex-phone.keyboard nav[hidden]');
    await capture.waitFor(() => document.activeElement?.tagName === 'TEXTAREA' && document.activeElement.getBoundingClientRect().bottom <= 395);
    yield await frame('draft-keyboard');
    await capture.evaluate(() => {
      delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new window.Event('resize'));
    });
    await wait('nav:not([hidden])');
    await until(() => JSON.stringify(state.snapshot).includes(draft), 'draft receipt');
    await capture.evaluate(() => window.history.back());
    await screen('[data-thread="101"]');
    await capture.evaluate(() => window.history.forward());
    await screen(field);
    await capture.waitFor(text => document.querySelector('textarea')?.value === text, draft);
    await until(() => state.chatScope === 'lease-1', 'first authenticated chat stream');
    await wait('[aria-label="Send message"]:enabled');
    await capture.reducedMotion(true);
    await capture.theme('dark');
    await capture.viewport(320, 660);
    // No failure, no invalidation. Even a confirmed chat must wait for the
    // new lease's roster. Refocusing Threads must reuse that answer.
    state.holdLeads = ownership.promise;
    await renew();
    await resumed('lease-2');
    await capture.waitFor(() => document.body.innerText.includes('Checking task ownership'));
    await wait('[aria-label="Send message"]:disabled');
    yield await frame('quiet-checking');
    ownership.resolve();
    state.holdLeads = null;
    await wait('[aria-label="Send message"]:enabled');
    assert.equal(state.closes, 1);
    assert.equal(state.opens, 2);
    assert.equal(state.cancelledOpens, 0);
    yield await frame('quiet-reconnected');
    await click('[data-tab=desk]');
    await screen('[data-focus=lead-12]');
    await click('[data-tab=threads]');
    await screen(field);
    await resumed('lease-2');
    await wait('[aria-label="Send message"]:enabled');
    assert.deepEqual(state.leadReads.filter(read => read.scope === 'lease-2'), [{ scope: 'lease-2', task: '11' }]);
    yield await frame('quiet-refocused');

    // The same task now belongs to another session. Keep the draft, never send.
    samples.leads = { ...roster, items: roster.items.map(card => card.task === 11 ? { ...card, session: 201 } : card) };
    samples['leads/11'].goal.session = 201;
    await renew();
    await resumed('lease-3');
    await capture.waitFor(() => document.body.innerText.includes('An earlier conversation'));
    await wait('[aria-label="Send message"]:disabled');
    assert.equal(state.leadEvents, 0);
    yield await frame('reserved-conversation');
    samples.leads = ordinary;
    // Resume requires a new lease. Exercise the real 25s HTTP deadline and
    // cancellation, keeping the host unavailable until the offline checkpoint.
    state.stallOpen = true;
    await renew();
    await until(() => state.cancelledOpens === 1, 'host request deadline', 32000);
    await wait('.notice[role=status] button');
    await wait('[aria-label="Send message"]:disabled');
    assert.equal(state.closes, 3);
    assert.equal(state.opens, 3);
    yield await frame('offline-narrow');
    state.stallOpen = false;
    await click('.notice[role=status] button');
    await resumed('lease-4');
    await wait('[data-tab=desk] [aria-label="2 need attention"]');
    assert.equal(state.leadEvents, 1);
    await until(() => state.leadReads.filter(read => read.scope === 'lease-4').length === 2, 'authenticated lead change refresh');
    await wait('[aria-label="Send message"]:enabled');
    yield await frame('reconnected-chat');
    // The handset tears down the old document before minting the next launch.
    await page.loadURL('data:text/html,' + encodeURIComponent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">'));
    await until(() => state.closes === 4, 'previous lease retirement');
    await until(() => JSON.parse(state.snapshot.values['elevenex.phone.v1.studio.navigation']).tab === 'threads', 'saved stack');
    await fixture.open(page);
    await screen(field);
    await resumed('lease-5');
    await wait('[aria-label="Send message"]:enabled');
    yield await frame('restored-chat');
    state.failReceipt = true;
    await capture.fill(field, draft + ' Check twice.');
    await wait('.notice[role=alert] button');
    await wait('[aria-label="Send message"]:disabled');
    yield await frame('device-recovery');
    await click('.notice[role=alert] button');
    await capture.waitFor(() => !document.querySelector('.notice'));
    await wait('[aria-label="Send message"]:enabled');
    await until(() => JSON.stringify(state.snapshot).includes('Check twice.'), 'reconciled draft');
    await click('[data-tab=tools]');
    await screen('[data-tool=terminal]');
    await capture.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    for (const [tab, selector, theme] of [
      ['tools', '.working', 'light'], ['projects', '[data-focus=add-project]', 'dark'], ['desk', '.island', 'light'],
    ]) {
      if (tab !== 'tools') await click('[data-tab=' + tab + ']');
      await screen(selector);
      for (const width of [320, 390]) {
        await capture.theme(width === 320 ? theme : theme === 'light' ? 'dark' : 'light');
        await capture.viewport(width, width === 320 ? 660 : 844);
        await capture.settle();
        assert.equal(await capture.evaluate(() => {
          const heading = document.querySelector('.working strong, .directory h2');
          if (!heading) return true;
          // A complete word can move to another line, but cannot split around an action.
          const range = document.createRange();
          range.setStart(heading.firstChild, 0);
          range.setEnd(heading.firstChild, heading.textContent.startsWith('Checkout') ? 8 : heading.textContent.length);
          return range.getClientRects().length === 1;
        }), true);
        yield await frame(tab + '-large-' + width);
      }
    }
    await capture.evaluate(() => document.documentElement.style.removeProperty('font-size'));
    await click('[data-tab=tools]');
    await screen('[data-tool=terminal]');
    await click('[data-tool=terminal]');
    await screen('[data-focus=terminal-1]');
    await click('[data-focus=terminal-1]');
    await screen('.xterm');
    await until(() => state.drawn, 'authenticated terminal output');
    yield await frame('terminal');
    await capture.viewport(320, 660);
    await capture.theme('dark');
    await click('[data-tab=desk]');
    await screen('[aria-label="Machine settings"]');
    await click('[aria-label="Machine settings"]');
    await screen('ex-phone-machine a');
    yield await frame('machine-narrow');
    await click('ex-phone-machine a');
    await until(() => returns === 1, 'Machines interception');
    assert.equal(state.logouts, 0);
    await capture.viewport(844, 390);
    await click('ex-phone-machine button[exButton]');
    await wait('ex-phone-machine h2:focus');
    await click('ex-phone-machine button.ph-link');
    await wait('ex-phone-machine button[exButton]:focus');
    await capture.press('Enter');
    await wait('ex-phone-machine h2:focus');
    yield await frame('disconnect-landscape');
    await click('ex-phone-machine button[variant=danger]');
    await until(() => returns === 2, 'logout interception');
    assert.equal(state.logouts, 1);
    assert.equal(state.launches, 2);
    assert.equal(state.viewers, 1);
    assert.equal(state.opens, 5);
    assert.equal(state.saves, 0);
    assert.ok(JSON.stringify(state.snapshot).includes(draft));
    assert.deepEqual(state.failures, []);
  } catch (issue) {
    console.error('Phone trial', state.launches, state.opens, state.streams, state.failures);
    throw issue;
  } finally {
    ownership.resolve();
    Object.assign(capture, original);
    privateCapture.dispose();
    phone.destroy();
    fixture.close();
  }
}
