import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installViewers } from '../../../apps/renderer/preview/phone/viewers/capture-fixture.mjs';
import { media } from '../../../apps/renderer/preview/phone/viewers/media.mjs';

// Run the actual desktop-gateway codecs on the isolated viewer exchange, in arrival order.
const { viewer } = createRequire(import.meta.url)('../../../apps/desktop/dist/phone/viewer.js');
function validateChannels(sockets) {
  for (const { view, traffic } of sockets) {
    const path = view.kind === 'browser' ? '/api/desktop-browser/runtime/tasks/11/stream' :
      '/api/desktop-workspace/tasks/11/apps/' + view.runId + '/view';
    const gateway = viewer({ path, query: '' }, 'preview-1');
    for (const event of traffic) {
      if (event.sent) {
        const sent = gateway.request(event.sent);
        assert.ok(Buffer.byteLength(sent) <= gateway.inputLimit);
      } else {
        const payload = Buffer.from(event.json ?? event.binary);
        assert.ok(payload.length <= gateway.outputLimit);
        assert.ok(gateway.response(payload, !!event.binary), 'The gateway dropped a trial response');
      }
    }
  }
}

/** pnpm desktop:capture scripts/desktop-capture/scenarios/phone-viewers.mjs --url http://127.0.0.1:4419 */
export default async function* viewers(c) {
  const page = '.page:not([inert]) ';
  const wait = selector => c.waitFor(css => document.querySelector(css), page + selector);
  const settled = async selector => {
    await wait(selector);
    await c.motion.finish();
    await c.settle();
    await c.waitFor(() => document.querySelectorAll('ex-phone-shell .page').length === 1);
  };
  const click = async selector => {
    await c.waitFor(css => document.querySelector(css)?.matches(':enabled'), page + selector);
    const css = page + selector;
    await c.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: 'nearest', inline: 'nearest' }), css);
    await c.settle();
    await c.click(css);
  };
  const byText = async text => {
    const selector = await c.evaluate((page, text) => {
      const buttons = Array.from(document.querySelectorAll(page + 'button'));
      const match = buttons.filter(el => el.getBoundingClientRect().width && el.innerText.trim() === text);
      if (match.length !== 1) throw new Error('Expected one button for ' + text + ', got ' + match.length);
      const path = [];
      for (let element = match[0]; element && !element.matches(page.trim()); element = element.parentElement) {
        const index = Array.from(element.parentElement.children).indexOf(element) + 1;
        path.unshift(element.localName + ':nth-child(' + index + ')');
      }
      return '> ' + path.join(' > ');
    }, page, text);
    await click(selector);
  };
  const route = (screen, detail = {}) => c.component('ex-phone-shell', (app, value) => app.nav.open(value),
    { screen, taskId: 11, ...detail });
  const trial = fn => c.component('ex-phone', fn);
  const messages = () => trial(phone => phone.trial.sockets.at(-1)?.messages);
  const key = value => '[data-focus="' + value + '"]';
  const action = value => '[aria-label="' + value + '"]';
  const canvas = 'ex-phone-viewer-screen canvas.visible';
  const keyboard = async height => {
    await c.evaluate(height => {
      if (height) Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: height });
      else delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new window.Event('resize'));
    }, height);
    await c.waitFor(height => !!document.querySelector('ex-phone.keyboard') === !!height, height);
    await c.settle();
    if (height) assert.ok(await c.evaluate(height => {
      const field = document.activeElement;
      const type = document.querySelector('.page:not([inert]) [data-focus=screen-type]');
      return field.matches('textarea') && field.getBoundingClientRect().top > 0 && type.getBoundingClientRect().bottom <= height;
    }, height), 'The text field and Type must remain above the keyboard');
  };
  const fittedPage = async () => {
    await c.waitFor(() => {
      const area = document.querySelector('.page:not([inert]) ex-phone-browser-surface .viewport');
      const sent = window.ng.getComponent(document.querySelector('ex-phone')).trial.sockets.at(-1)?.messages;
      const layout = sent?.findLast(item => item.method === 'layout')?.body;
      return area?.querySelector('canvas.enabled') && layout?.width === Math.max(100, area.clientWidth) &&
        layout.height === Math.max(100, area.clientHeight);
    });
  };
  const capture = async name => {
    await c.motion.finish();
    await c.settle();
    const meta = await c.evaluate(() => {
      const active = document.querySelector('.page:not([inert])');
      const nodes = [...active.querySelectorAll('button, input, textarea, summary')].filter(el => !el.disabled && el.getBoundingClientRect().width);
      const small = nodes.filter(el => el.offsetHeight < 44 || el.offsetWidth < 44)
        .map(el => [el.getAttribute('aria-label') || el.textContent, el.offsetWidth, el.offsetHeight]);
      const clipped = [document.body, active.querySelector('main'), active.querySelector('header')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.tagName, el.scrollWidth, el.clientWidth]);
      return { theme: document.documentElement.dataset.theme, small, clipped, width: innerWidth, height: innerHeight,
        focus: document.activeElement?.dataset.focus, screen: active.dataset.screen, frames: active.querySelectorAll('iframe,script,object,embed').length };
    });
    assert.deepEqual(meta.small, [], 'controls at ' + name);
    assert.deepEqual(meta.clipped, [], 'width at ' + name);
    assert.equal(meta.frames, 0);
    return { name, inspect: [page + 'main', page + 'canvas', page + 'input', page + 'button', 'ex-phone-shell nav'], metadata: meta };
  };
  const touch = async (scroll = false) => {
    const point = await c.evaluate(css => {
      const rect = document.querySelector(css).getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width * .42), y: Math.round(rect.top + rect.height * .6) };
    }, page + canvas);
    const send = (type, touchPoints) => c.cdp('Input.dispatchTouchEvent', { type, touchPoints });
    await send('touchStart', [point]);
    if (scroll) for (const dy of [12, 24, 42]) await send('touchMove', [{ ...point, y: point.y - dy }]);
    await send('touchEnd', []);
    await c.settle();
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
  await settled('[data-tool=browser]');
  await c.component('ex-phone', installViewers, await media());
  const ids = await trial(({ trial: { first, second, blank, run, request, ended } }) => ({ first, second, blank, run, request, ended }));
  await click('[data-tool=browser]');
  await settled(key('viewer-tab-' + ids.first));
  assert.equal(await trial(phone => phone.trial.sockets.length), 0);
  yield await capture('tabs');
  await click(key('viewer-tab-' + ids.first));
  await settled(canvas);
  assert.equal(await c.evaluate(() => new window.URLSearchParams(location.search).get('tabId')), ids.first);
  yield await capture('browser');
  await c.cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  await touch();
  await touch(true);
  await c.cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  const gestures = (await messages()).filter(item => item.method === 'input').flatMap(item => item.body.input.events ?? [item.body.input]);
  assert.deepEqual(gestures.slice(0, 2).map(event => event.type), ['down', 'up']);
  assert.ok(gestures.some(event => event.kind === 'wheel' && event.deltaY > 0));
  await click(key('screen-drag'));
  await c.cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  await touch(true);
  await c.cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await click(key('screen-drag'));
  const drag = (await messages()).filter(item => item.method === 'input').flatMap(item => item.body.input.events ?? [item.body.input]);
  assert.ok(drag.some(event => event.kind === 'pointer' && event.type === 'move' && event.buttons === 1));
  assert.equal(drag.at(-1).type, 'up');
  await click(action('Keyboard'));
  await wait('textarea:not([hidden])');
  await c.fill(page + 'textarea', 'Olá');
  await click(key('screen-type'));
  await click(action('Send Enter'));
  assert.ok((await messages()).some(event => event.body?.input?.text === 'Olá'));
  await c.fill(page + 'textarea', 'Unsent');
  yield await capture('keyboard');
  await keyboard(302);
  await fittedPage();
  yield await capture('software-keyboard');
  await keyboard(0);
  await c.evaluate(() => document.querySelector('.page:not([inert]) textarea').setSelectionRange(1, 4));
  await c.settle();
  await click(action('Keyboard'));
  await wait(canvas);
  await click(key('page-back'));
  await wait(key('page-forward') + ':enabled');
  await click(key('page-forward'));
  await c.fill(page + key('browser-address'), 'http://localhost:3000/missing');
  await c.press('Enter');
  await wait('[role=alert]');
  yield await capture('page-failed');
  await c.fill(page + key('browser-address'), 'http://localhost:3000/checkout');
  await c.press('Enter');
  await wait(canvas);
  await click(action('Show tabs'));
  assert.ok((await messages()).some(item => item.method === 'cancel'));
  await click(key('viewer-tab-' + ids.second));
  await wait('ex-phone-browser .ph-empty');
  await settled('ex-phone-browser .ph-empty');
  const before = await messages();
  assert.ok(!before.some(item => item.body?.tabId === ids.second));
  yield await capture('agent');
  await byText('Take control');
  await click(key('confirm-tab'));
  await wait(canvas);
  assert.ok((await messages()).some(item => item.body?.kind === 'takeover' && item.body.tabId === ids.second));
  await click(key('tab-options'));
  await byText('Allow agent access');
  await wait(key('confirm-tab'));
  yield await capture('agent-handoff');
  await byText('Cancel');
  assert.ok(!(await messages()).some(item => item.body?.kind === 'handoff'));
  await trial(phone => phone.trial.sockets.at(-1).end(4001));
  await wait(key('viewer-tab-' + ids.first));
  const connections = await trial(phone => phone.trial.sockets.length);
  assert.equal(connections, 1, 'Switching tabs keeps the same viewer');
  yield await capture('taken');
  await trial(phone => { phone.trial.browser.videoStream = 'h264'; });
  await click(key('viewer-tab-' + ids.second));
  await wait(canvas);
  assert.ok((await messages()).some(item => item.body?.action === 'ack' && item.body.sequence === 1));
  yield await capture('browser-video');
  await click(action('Show tabs'));
  assert.ok((await messages()).some(item => item.body?.action === 'stop'));
  await click(key('viewer-tab-' + ids.blank));
  await settled(key('browser-address'));
  assert.equal(await c.evaluate(() => new window.URLSearchParams(location.search).get('tabId')), ids.blank);
  assert.equal(await c.evaluate(() => document.querySelector('ex-phone-browser .ph-empty strong').innerText), 'New tab');
  await c.viewport(320, 620);
  await c.press('Tab');
  yield await capture('blank-tab');
  await click(action('Show tabs'));
  const beforeFallback = (await messages()).length;
  await trial(phone => { phone.trial.sockets.at(-1).mode = 'bad-video'; });
  await click(key('viewer-tab-' + ids.first));
  await settled(canvas);
  const fallback = (await messages()).slice(beforeFallback);
  assert.ok(fallback.some(item => item.body?.action === 'stop') && fallback.some(item => item.method === 'frame'));
  await click(action('Keyboard'));
  await wait(canvas);
  assert.deepEqual(await c.evaluate(() => {
    const field = document.querySelector('.page:not([inert]) textarea');
    return [field.value, field.selectionStart, field.selectionEnd];
  }), ['Unsent', 1, 4]);
  await click(action('Keyboard'));
  await fittedPage();
  yield await capture('narrow-page');
  await click(action('Disconnect browser'));
  await trial(phone => { phone.trial.mode = 'hold'; });
  await click(key('viewer-tab-' + ids.second));
  await settled('ex-phone-browser .ph-empty button');
  yield await capture('connecting');
  await byText('Cancel');
  await wait(key('viewer-tab-' + ids.first));
  await trial(phone => { phone.trial.mode = 'bad-jpeg'; });
  await click(key('viewer-tab-' + ids.first));
  await settled('ex-phone-browser-surface [role=status] button');
  yield await capture('picture-failed');
  await byText('Try again');
  await trial(phone => { phone.trial.mode = 'normal'; phone.trial.sockets.at(-1).mode = 'normal'; });
  await fittedPage();
  await c.viewport(760, 360);
  await fittedPage();
  yield await capture('browser-landscape');
  await click(action('Show tabs'));
  const beforeNew = await trial(phone => phone.trial.sockets.length);
  await click(key('new-tab'));
  await settled(key('browser-address'));
  const created = await trial(phone => phone.trial.browser.active);
  assert.ok(![ids.first, ids.second, ids.blank].includes(created));
  assert.equal(await c.evaluate(() => new window.URLSearchParams(location.search).get('tabId')), created);
  assert.equal(await trial(phone => phone.trial.sockets.length), beforeNew, 'New tab reuses the active viewer');
  await click(key('tab-options'));
  await byText('Close tab');
  await click(key('confirm-tab'));
  await wait(key('viewer-tab-' + ids.first));
  assert.equal(await trial(phone => phone.trial.browser.tabs.length), 3);
  await c.viewport(390, 844);

  await route('apps');
  await settled(key('viewer-app-' + ids.run));
  await c.theme('dark');
  yield await capture('apps');
  await click(key('viewer-app-' + ids.request));
  await settled('[aria-label="App command"]');
  yield await capture('launch-review');
  await byText('Decline');
  await click(key('confirm-app'));
  await wait(key('all-apps'));
  assert.equal(await trial(phone => phone.trial.requests.filter(resource => resource.body?.type === 'decline').length), 1);
  await click(key('all-apps'));
  await settled(key('viewer-app-' + ids.run));
  await click(key('viewer-app-' + ids.run));
  await settled(canvas);
  assert.deepEqual(await messages(), [{ seen: 1 }]);
  assert.equal(await c.evaluate(() => new window.URLSearchParams(location.search).get('runId')), ids.run);
  yield await capture('watch-app');
  await click(key('control-app'));
  await c.cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  await touch();
  await touch(true);
  await c.cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  await c.press('ArrowDown');
  await click(action('Keyboard'));
  await c.fill(page + 'textarea', 'hello');
  await keyboard(310);
  yield await capture('app-keyboard');
  await keyboard(0);
  await click(key('screen-type'));
  const appInput = (await messages()).filter(item => item.input);
  assert.ok(appInput.length >= 5 && appInput.every(item => item.scene === 17));
  assert.ok(appInput.some(item => item.input.kind === 'wheel'));
  assert.ok(appInput.some(item => item.input.text === 'hello'));
  await trial(phone => phone.trial.sockets.at(-1).reply({ refused: 'permission' }));
  await wait(key('control-app'));
  assert.ok((await messages()).at(-1).release);
  yield await capture('permission');
  await click(key('toggle-output'));
  await wait('pre[aria-label="App output"]');
  await c.waitFor(() => document.querySelector('pre[aria-label="App output"]')?.textContent.includes('settled once'));
  await c.evaluate(() => { document.querySelector('pre[aria-label="App output"]').scrollTop = 42; });
  await wait(key('latest-output'));
  yield await capture('output-paused');
  await click(key('toggle-output'));
  await wait(canvas);
  await click(key('toggle-output'));
  await wait(key('latest-output'));
  assert.ok(await c.evaluate(() => Math.abs(document.querySelector('pre[aria-label="App output"]').scrollTop - 42) < 2));
  await trial(phone => { phone.trial.mode = 'bad-video'; });
  await click(key('toggle-output'));
  await wait(key('reconnect-app'));
  yield await capture('video-failed');
  await trial(phone => { phone.trial.mode = 'normal'; });
  await click(key('reconnect-app'));
  await wait(canvas);
  await c.viewport(320, 568);
  await click(key('control-app'));
  await wait(key('release-app'));
  yield await capture('narrow-app');
  await c.viewport(760, 360);
  await click('ex-phone-viewer-screen [aria-label="Change app zoom"]');
  await click('ex-phone-viewer-screen [aria-label="Change app zoom"]');
  yield await capture('app-landscape');
  await c.viewport(320, 620);
  await c.reducedMotion(true);
  await trial(phone => { phone.trial.empty = true; });
  await click(key('all-apps'));
  await settled('ex-phone-apps .ph-empty');
  yield await capture('empty-apps');
  await trial(phone => { phone.trial.empty = false; });

  await route('artefacts');
  await settled(key('viewer-doc-retry-2'));
  yield await capture('catalog-narrow');
  await click(`[data-focus='folder-["Review"]']`);
  assert.equal(await c.evaluate(() => !!document.querySelector('[data-focus=viewer-doc-latency-3]')), false);
  await click(`[data-focus='folder-["Review"]']`);
  await wait(key('viewer-doc-latency-3'));
  await click(key('older'));
  await wait(key('viewer-doc-notes-1'));
  await click(key('viewer-doc-notes-1'));
  await settled('article pre');
  assert.equal(await c.evaluate(() => document.querySelector('article pre').textContent), 'Posted once. No duplicate charges.');
  await c.evaluate(() => {
    const node = document.querySelector('article pre').firstChild;
    const selection = document.getSelection();
    selection.setBaseAndExtent(node, 0, node, 11);
  });
  await c.waitFor(() => document.querySelector('ex-phone-artefacts .copy')?.textContent.includes('Copy selection'));
  await byText('Copy selection');
  assert.equal(await trial(phone => phone.trial.copied.at(-1)), 'Posted once');
  yield await capture('text-selection');
  await click(action('Back'));
  await settled(key('viewer-doc-notes-1'));
  await byText('Newer');
  await wait(key('viewer-doc-retry-2'));
  await click(key('viewer-doc-retry-2'));
  await settled('article ex-markdown');
  assert.equal(await c.evaluate(() => new window.URLSearchParams(location.search).get('id')), 'retry');
  yield await capture('markdown');
  await click(key('contents'));
  await byText('Example');
  await wait('[data-current]');
  await click(key('copy-reference'));
  assert.equal(await trial(phone => phone.trial.copied.at(-1)), 'elevenex-artefact:11/retry@2#example');
  await click(key('versions'));
  await wait(key('viewer-doc-retry-1'));
  yield await capture('versions');
  await click(key('viewer-doc-retry-1'));
  await settled('article pre');
  assert.equal(await c.evaluate(() => document.querySelector('article pre').textContent), 'Keep a stable key.');
  await route('artefacts', { id: 'latency', revision: 3, part: 'point-1-2' });
  await settled(key('chart'));
  await click(action('Next value'));
  await click(key('copy-reference'));
  assert.equal(await trial(phone => phone.trial.copied.at(-1)), 'elevenex-artefact:11/latency@3#point-1-3');
  yield await capture('chart');
  await c.theme('light');
  await c.viewport(390, 844);
  await route('artefacts', { id: 'receipt', revision: 1 });
  await settled('article img');
  await c.waitFor(() => document.querySelector('article img')?.naturalWidth > 0);
  yield await capture('image');
  await click(action('Zoom in'));
  // Wait for the error view before the runner tries to settle in-progress image decodes.
  await c.evaluate(() => window.ng.getComponent(document.querySelector('ex-phone-shell')).nav.open({
    screen: 'artefacts', taskId: 11, id: 'broken', revision: 1,
  }));
  await settled('article [role=alert]');
  yield await capture('image-failed');
  await route('artefacts', { id: 'report', revision: 4, part: 'retry' });
  await settled('article mark');
  assert.equal(await c.evaluate(() => document.querySelector('article mark').textContent), 'Retry flow');
  assert.equal(await c.evaluate(() => document.querySelectorAll('article img,article script,article iframe').length), 0);
  yield await capture('html-inert');
  await byText('View source');
  await wait('article mark');
  yield await capture('html-source');
  await click(key('contents'));
  await byText('proof/summary.html');
  await settled('article pre');
  assert.ok(await c.evaluate(() => document.querySelector('article pre').textContent.includes('settled once')));
  await click(key('contents'));
  await byText('Retry flow');
  await settled('article mark');
  assert.equal(await c.evaluate(() => document.querySelector('article mark').textContent), '<h2 id="retry">');
  await byText('Read text');
  assert.equal(await c.evaluate(() => document.querySelector('article mark').textContent), 'Retry flow');
  await click(key('contents'));
  await byText('proof/receipt.png');
  await wait('ex-phone-artefact-image img');
  await c.waitFor(() => document.querySelector('ex-phone-artefact-image img')?.naturalWidth > 0);
  await byText('Back to page');
  await wait('article mark');

  await c.reducedMotion(false);
  await trial(phone => { phone.trial.hold = true; });
  await c.evaluate(() => window.ng.getComponent(document.querySelector('ex-phone-shell')).nav.open({
    screen: 'artefacts', taskId: 11, id: 'notes', revision: 1,
  }));
  await c.waitFor(() => !!window.ng.getComponent(document.querySelector('ex-phone')).trial.resume);
  await c.evaluate(() => {
    const trial = window.ng.getComponent(document.querySelector('ex-phone')).trial;
    trial.hold = false;
    window.ng.getComponent(document.querySelector('ex-phone-shell')).nav.open({
      screen: 'artefacts', taskId: 11, id: 'retry', revision: 2, part: 'rules',
    });
  });
  await c.reducedMotion(true);
  await settled('article [data-current]');
  assert.equal(await trial(phone => phone.trial.cancelled), 1);
  assert.ok(await c.evaluate(() => document.querySelector('article [data-current]').textContent.includes('Rules')));
  yield await capture('interrupted-link');
  await trial(phone => { phone.trial.fail = true; });
  await route('artefacts', { id: 'receipt', revision: 9 });
  await settled('[role=alert]');
  yield await capture('revision-unavailable');
  validateChannels(await trial(phone => phone.trial.sockets.map(({ view, traffic }) => ({ view, traffic }))));
  assert.equal(await trial(phone => phone.trial.sockets.every(socket => socket.readyState === window.WebSocket.CLOSED)), true);
}
