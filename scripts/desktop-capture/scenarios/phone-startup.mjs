import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { Capture } from '../driver.mjs';
import { connectFixture } from '../../../apps/renderer/preview/phone/connect-fixture.mjs';
import { browserEntry } from '../../../apps/renderer/preview/phone/startup/browser.mjs';

const require = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url));
const { BrowserWindow } = require('electron');

// pnpm desktop:build, then pnpm desktop:capture scripts/desktop-capture/scenarios/phone-startup.mjs --built
export default async function* startup(capture) {
  for (const native of [true, false]) {
    for (const fault of ['entry', 'bootstrap', 'chunk', 'slow']) yield* trial(capture, native, fault);
  }
}

async function* trial(capture, native, fault) {
  const phone = new BrowserWindow({ show: false, frame: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'startup-' + randomUUID(),
  } });
  const page = phone.webContents;
  const original = { ...capture };
  const diagnostics = { errors: [], warnings: [], droppedDiagnostics: 0 };
  const label = (native ? 'connect-' : 'browser-') + fault;
  const gate = Promise.withResolvers();
  let fixture, driver, intercept;
  try {
    await page.loadURL('data:text/html,' + encodeURIComponent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">'));
    driver = new Capture(phone, capture.nativeTheme, capture.options, diagnostics);
    fixture = native ? await connectFixture({}) : await browserEntry();
    if (native) page.setUserAgent(page.getUserAgent() + ' ElevenexPhone/1 ElevenexConnect/1');
    page.setWindowOpenHandler(() => ({ action: 'deny' }));
    let attempts = 0, unexpected = 0;
    const target = fault === 'entry' || fault === 'bootstrap' ? /^\/main-[\w-]+\.js$/ : /^\/chunk-[\w-]+\.js$/;
    const respond = async ({ requestId, request }) => {
      const { origin, pathname } = new URL(request.url);
      if (origin !== fixture.origin) {
        unexpected++;
        return driver.cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      }
      if (target.test(pathname) && !attempts) {
        attempts++;
        if (fault === 'bootstrap') {
          // Force Angular's real bootstrap to reject without replacing any script.
          const { root } = await driver.cdp('DOM.getDocument');
          const { nodeId } = await driver.cdp('DOM.querySelector', { nodeId: root.nodeId, selector: 'ex-phone-root' });
          await driver.cdp('DOM.removeNode', { nodeId });
        } else if (fault === 'slow') await gate.promise;
        else return driver.cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      }
      if (native) return driver.cdp('Fetch.continueRequest', { requestId });
      return driver.cdp('Fetch.fulfillRequest', { requestId, ...await fixture.respond(request) });
    };
    intercept = (_event, method, params) => {
      if (method === 'Fetch.requestPaused') void respond(params).catch(() => {
        unexpected++;
        void driver.cdp('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Failed' }).catch(() => {});
      });
    };
    page.debugger.on('message', intercept);
    page.on('will-navigate', event => {
      if (native || event.url !== fixture.origin + '/') event.preventDefault();
    });
    Object.assign(capture, driver);
    await capture.initialize();
    await capture.cdp('Fetch.enable');
    await capture.viewport(320, 660);
    await capture.theme(native === (fault !== 'chunk') ? 'dark' : 'light');
    await capture.reducedMotion(fault !== 'slow');
    await fixture.open(page);
    await capture.waitFor(() => !!document.querySelector('#phone-launch'));
    if (fault !== 'entry') await capture.waitFor(() => !!document.querySelector('#phone-launch[data-entry]'));
    assert.equal(attempts, 1, label);
    const frame = name => ({ name: label + '-' + name, inspect: ['#phone-launch', 'h1', 'a', ':focus'] });
    if (fault === 'slow') {
      assert.ok(!(await capture.accessibility()).some(node => node.role === 'link'));
      yield frame('opening');
    }
    await capture.waitFor(() => getComputedStyle(document.querySelector('#phone-launch p')).visibility === 'visible');
    const action = native ? 'Back to Machines' : 'Reload Elevenex';
    const links = (await capture.accessibility()).filter(node => node.role === 'link');
    assert.deepEqual(links.map(node => node.name), [action]);
    assert.ok(await capture.evaluate((connect, failure) => {
      const screen = document.querySelector('#phone-launch');
      const link = [...screen.querySelectorAll('a')].find(item => item.checkVisibility({ visibilityProperty: true }));
      return !window.elevenex && !document.cookie && !document.querySelector('ex-phone') &&
        !!document.querySelector('meta[name=elevenex-connect]') === (connect && failure === 'entry') &&
        screen.hasAttribute('data-failed') === (failure === 'chunk' || failure === 'bootstrap') &&
        link?.href === location.origin + (connect ? '/phone/machines' : '/') &&
        (!connect || link.target === '_top') && !/127\.0\.0\.1|[a-f0-9]{64}/.test(document.body.innerText);
    }, native, fault));
    await capture.press('Tab');
    await capture.waitFor(() => document.activeElement.matches('#phone-launch a'));
    yield frame('recovery');
    assert.equal(fixture.state.opens, 0);
    if (native) assert.ok(fixture.state.failLoad);
    if (fault === 'chunk') {
      await capture.viewport(660, 320);
      await capture.evaluate(() => {
        document.documentElement.style.fontSize = '32px';
        document.activeElement.scrollIntoView({ block: 'center' });
      });
      await capture.settle();
      assert.ok(await capture.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        document.activeElement.getBoundingClientRect().bottom <= innerHeight));
      yield frame('large-landscape');
    }
    if (fault === 'slow') {
      gate.resolve();
    } else {
      const navigation = once(page, 'will-navigate', { signal: AbortSignal.timeout(5000) });
      await capture.press('Enter');
      const [event] = await navigation;
      assert.equal(event.url, fixture.origin + (native ? '/phone/machines' : '/'));
    }
    if (!native || fault === 'slow') {
      await capture.waitFor(connect => !!document.querySelector(connect ? 'ex-phone-connect button' : 'ex-phone-pairing form'), native);
      assert.ok(await capture.evaluate(() => !document.querySelector('#phone-launch, meta[name=elevenex-connect]') &&
        document.querySelector('ex-phone').checkVisibility()));
      assert.ok(!(await capture.accessibility()).some(node => node.name === 'Reload Elevenex'));
      yield frame('handoff');
    }
    if (native) {
      assert.equal(fixture.state.launches, 1);
      assert.deepEqual(fixture.state.failures, []);
      assert.equal(fixture.state.failLoad, fault !== 'slow');
    } else {
      assert.equal(fixture.state.documents, fault === 'slow' ? 1 : 2);
      assert.equal(fixture.state.opens, 1);
    }
    assert.equal(unexpected, 0);
    // Account for the exact injected network fault and the unpaired browser's 401.
    const expected = fault === 'entry' || fault === 'chunk'
      ? ['net::ERR_BLOCKED_BY_CLIENT.Inspector (Script)', 'Failed to load resource: net::ERR_BLOCKED_BY_CLIENT.Inspector'] : [];
    if (!native) expected.push('HTTP 401: ' + fixture.origin + '/phone/open', 'Failed to load resource: the server responded with a status of 401 (Unauthorized)');
    assert.deepEqual(diagnostics.errors.sort(), expected.sort(), label);
    assert.equal(diagnostics.droppedDiagnostics, 0);
    original.connection.report.warnings.push(...diagnostics.warnings);
  } finally {
    gate.resolve();
    Object.assign(capture, original);
    if (intercept) page.debugger.off('message', intercept);
    driver?.dispose();
    fixture?.close?.();
    phone.destroy();
  }
}
