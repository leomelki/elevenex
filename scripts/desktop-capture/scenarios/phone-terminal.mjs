import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installTerminalCapture } from '../../../apps/renderer/preview/phone/terminal/capture-fixture.mjs';

const { nativeImage } = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url))('electron');

/** Run on the loopback component preview. Only this disposable document has synthetic terminal I/O. */
export default async function* phoneTerminal(capture) {
  const page = '.page:not([inert]) ';
  const key = 'textarea[aria-label="Type in terminal"]';
  const live = '.xterm';
  const wait = selector => capture.waitFor(css => document.querySelector(css), page + selector);
  const settle = async selector => {
    await wait(selector);
    await capture.motion.finish();
    await capture.settle();
    await capture.waitFor(() => document.querySelectorAll('ex-phone-shell .page').length === 1);
  };
  const click = async selector => {
    await wait(selector);
    await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'nearest', inline: 'nearest' }), page + selector);
    await capture.settle();
    await capture.click(page + selector);
  };
  const action = async label => {
    const selector = await capture.evaluate((root, text) => {
      const match = [...document.querySelectorAll(root + 'button')].find(button =>
        button.getBoundingClientRect().width > 0 && button.textContent.trim() === text);
      if (!match) throw new Error('Button missing ' + text);
      for (const prior of document.querySelectorAll('[data-capture-tap]')) prior.removeAttribute('data-capture-tap');
      match.setAttribute('data-capture-tap', '');
      return '[data-capture-tap]';
    }, page, label);
    await click(selector);
  };
  const preview = (fn, ...args) => capture.evaluate(fn, ...args);
  const messages = () => preview(() => window.terminalPreview.messages);
  const input = () => preview(() => window.terminalPreview.inputs.join(''));
  const sizing = async (width, height) => {
    await capture.viewport(width, height);
    await capture.waitFor((width, height) => {
      const box = document.querySelector('ex-phone').getBoundingClientRect();
      return Math.abs(width - box.width) < 1 && Math.abs(height - box.height) < 1;
    }, width, height);
    await capture.settle();
  };
  const keyboard = async height => {
    await capture.evaluate(height => {
      if (height) Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: height });
      else delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new window.Event('resize'));
    }, height);
    await capture.waitFor(height => document.querySelector('ex-phone')?.classList.contains('keyboard') === !!height, height);
    await fitted();
  };
  // The computer acknowledges the proposed size in a later output frame.
  const fitted = async () => {
    await capture.waitFor(() => {
      const host = document.querySelector('.screen'), grid = host?.querySelector('.xterm-screen');
      if (!grid || !grid.clientHeight) return false;
      const free = host.clientHeight - grid.clientHeight;
      return free >= -1 && free < 32 && grid.clientWidth <= host.clientWidth + 1;
    });
    await capture.settle();
  };
  const outputFrame = async name => {
    await fitted();
    const shot = await frame(name);
    // A drawn receipt and the screen reader mirror can both succeed on a blank
    // screen. Check actual ink across several cells, excluding the toolbar.
    const clip = await preview(() => {
      const { x, y, width, height } = document.querySelector('.screen').getBoundingClientRect();
      return { x, y, width, height, scale: 1 };
    });
    const { data } = await capture.cdp('Page.captureScreenshot', { format: 'png', clip });
    const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
    const pixels = image.toBitmap(), { width, height } = image.getSize();
    let columns = 0;
    for (let x = 0; x < width; x++) {
      for (let y = 0; y < height; y++) {
        const offset = (y * width + x) * 4;
        // Compare green to the blank top-left pixel in either theme.
        if (Math.abs(pixels[offset + 1] - pixels[1]) > 48) { columns++; break; }
      }
    }
    assert.ok(columns > 40, 'Expected visible terminal text at ' + name);
    shot.metadata.inkColumns = columns;
    return shot;
  };
  const frame = async name => {
    await capture.motion.finish();
    await capture.settle();
    const layout = await capture.evaluate(root => {
      const current = document.querySelector(root);
      const rect = element => element.getBoundingClientRect();
      const bounds = rect(document.querySelector('ex-phone'));
      const tiny = [...current.querySelectorAll('button, input, textarea:not(.xterm-helper-textarea)')]
        .filter(el => rect(el).width > 0 && (rect(el).width < 43.9 || rect(el).height < 43.9))
        .map(el => [el.getAttribute('aria-label') || el.textContent.trim().slice(0, 40), rect(el).width, rect(el).height]);
      const clipped = [current, ...current.querySelectorAll('header, main, .keys, .entry, .toolbar')].filter(el =>
        rect(el).width && el.scrollWidth > el.clientWidth + 1).map(el => [el.className || el.tagName, el.scrollWidth, el.clientWidth]);
      const field = current.querySelector('textarea[aria-label="Type in terminal"]');
      const screen = current.querySelector('.screen');
      return { tiny, clipped, fieldBottom: field && rect(field).bottom, phoneBottom: bounds.bottom,
        terminalHeight: screen && rect(screen).height, viewport: [innerWidth, innerHeight],
        selected: document.querySelector('nav [aria-current=page]')?.dataset.tab,
        navigation: !document.querySelector('ex-phone-shell nav').hidden,
        theme: document.documentElement.dataset.theme, focus: document.activeElement?.getAttribute('aria-label') };
    }, page.trim());
    assert.deepEqual(layout.tiny, [], 'controls at ' + name);
    assert.deepEqual(layout.clipped, [], 'overflow at ' + name);
    assert.equal(layout.selected, 'tools');
    if (layout.fieldBottom) {
      assert.ok(layout.fieldBottom <= layout.phoneBottom + 1, 'entry fits at ' + name);
      assert.ok(layout.terminalHeight >= 55, 'screen fits at ' + name);
    }
    return { name, inspect: ['ex-phone', 'ex-phone-shell nav', page + 'header', page + 'main', page + '.screen', page + key],
      metadata: layout };
  };
  const run = n => '[data-focus="terminal-' + (n === 1 ? 1798752407 : n) + '"]';
  const controls = 'button[aria-label="Terminal controls"]';
  const back = 'button[aria-label=Back]';
  const list = 'button[aria-current="true"][data-focus^="terminal-"]';
  const confirm = '.confirm button:last-child';
  const touch = async selector => {
    const point = await capture.evaluate(css => {
      const bounds = document.querySelector(css).getBoundingClientRect();
      return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    }, page + selector);
    await capture.cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await capture.cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await capture.settle();
  };

  await capture.viewport(390, 844);
  await capture.theme('light');
  await capture.reducedMotion(false);
  await capture.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await capture.settle();
  await preview(() => {
    window.history.pushState(null, '', '/phone');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await capture.waitFor(() => document.querySelector('ex-phone-shell') && !document.activeViewTransition);
  await capture.component('ex-phone-shell', shell => shell.nav.tools(11));
  await settle('[data-tool=terminal]');
  await click('[data-tool=terminal]');
  await settle('[data-focus=new-shell]');
  yield await frame('empty-shells');
  await capture.component('ex-phone', installTerminalCapture);
  await action('Refresh');
  await settle(run(1));
  assert.equal(await preview(() => window.terminalPreview.views.length), 0);
  yield await frame('shells-and-scripts');
  await capture.motion.freeze();
  await click('[data-focus=new-shell]');
  await wait(confirm);
  await capture.motion.seek(96);
  yield { name: 'review-in-motion', inspect: ['.confirm', 'ex-phone-shell nav'] };
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('.confirm'));
  await capture.motion.play();
  await settle(run(1));
  assert.equal(await preview(() => document.activeElement?.dataset.focus), 'new-shell');
  await click('[data-focus=script-0]');
  await settle(confirm);
  assert.match(await preview(() => document.querySelector('.confirm').textContent), /pnpm test/);
  yield await frame('review-script');
  await action('Cancel');
  assert.equal(await preview(() => window.terminalPreview.writes.length), 0);
  await click(run(1));
  await settle(live);
  await settle(key);
  await capture.waitFor(() => window.terminalPreview.messages.some(msg => msg.type === 'drawn'));
  assert.equal(await preview(css => document.querySelector(css).getAttribute('aria-current'), page + run(1)), 'true');
  assert.equal(await preview(() => new window.URLSearchParams(location.search).get('runId')), '00000000-0000-4000-8000-000000000001');
  yield await outputFrame('terminal-light');
  await click(key);
  await capture.press('c', 2);
  await settle(confirm);
  assert.match(await preview(() => document.querySelector('.confirm').textContent), /Interrupt/);
  await action('Cancel');
  assert.equal(await input(), '');
  await settle(key);
  await click(key);
  await capture.cdp('Input.insertText', { text: 'printf "été"' });
  await capture.press('Enter');
  await capture.waitFor(() => window.terminalPreview.inputs.length === 2);
  assert.equal(await input(), 'printf "été"\r');
  await keyboard(345);
  await capture.waitFor(() => document.querySelector('.receipt')?.textContent.includes('Received'));
  yield await outputFrame('typing');
  await touch('button[aria-label=Control]');
  await capture.waitFor(() => document.querySelector('button[aria-label=Control]').getAttribute('aria-pressed') === 'true');
  await capture.cdp('Input.insertText', { text: 'a' });
  await touch('button[aria-label=ArrowUp]');
  await touch('button[aria-label=Escape]');
  await touch('button[aria-label=Tab]');
  assert.ok((await input()).endsWith('\x01\x1b[A\x1b\t'), 'touch controls and Ctrl');
  await keyboard(0);
  await capture.theme('dark');
  await sizing(320, 660);
  await settle(key);
  yield await outputFrame('narrow-dark');
  await keyboard(264);
  yield await frame('narrow-keyboard');
  await keyboard(0);
  await preview(() => { document.documentElement.style.fontSize = '20px'; });
  yield await frame('larger-type');
  await preview(() => { document.documentElement.style.removeProperty('font-size'); });
  await capture.cdp('Input.imeSetComposition', { text: 'とう', selectionStart: 2, selectionEnd: 2 });
  const beforeComposition = await input();
  await capture.cdp('Input.insertText', { text: '東京' });
  assert.equal(await input(), beforeComposition + '東京', 'committed composition is delivered once');
  await capture.waitFor(() => window.terminalPreview.messages.some(msg =>
    msg.type === 'drawn' && msg.at === window.terminalPreview.after));
  await click('[aria-label="Hide keyboard"]');
  await click('button[aria-label="Output history and copy"]');
  await settle('[aria-label="Terminal output"][readonly]');
  const output = await preview(() => document.querySelector('ex-phone-terminal-text textarea').value);
  assert.match(output, /pnpm test.+34 tests passed.+printf "été".+東京/s);
  yield await frame('output-history');
  await capture.fill('ex-phone-terminal-text input[type=search]', 'payments');
  await action('Next');
  await action('Copy');
  assert.equal(await preview(() => window.terminalPreview.copied), 'payments');
  yield await frame('history-selection');
  await click(back);
  await settle(key);
  await click(controls);
  await settle('.scroll');
  yield await frame('controls-dark');
  await action('Recent context');
  await settle('textarea[readonly].ph-field');
  await action('Copy');
  assert.equal(await preview(() => window.terminalPreview.copied), '34 tests passed\n6.2 seconds');
  yield await frame('context');
  await click(back);
  await settle(key);
  await preview(() => window.terminalPreview.print('\x1b[?2004h'));
  await capture.waitFor(() => window.terminalPreview.messages.at(-1)?.at === window.terminalPreview.after);
  await click('.toolbar button.ph-link');
  await settle('ex-phone-terminal-text textarea');
  await action('Read clipboard');
  await settle('ex-phone-terminal-text .choices button:last-child:enabled');
  yield await frame('review-multiline');
  await click('ex-phone-terminal-text .choices button:last-child');
  await settle(key);
  assert.ok((await input()).endsWith('\x1b[200~printf "ready"\rpnpm test\x1b[201~'));
  await preview(() => window.terminalPreview.print('\x1b[?2004l'));
  await capture.reducedMotion(true);
  await sizing(740, 330);
  await settle(key);
  yield await outputFrame('landscape');
  await click(key);
  await keyboard(185);
  await capture.waitFor(() => window.terminalPreview.messages.some(msg => msg.type === 'resize' && msg.size.cols > 60 && msg.size.rows < 5));
  yield await outputFrame('landscape-keyboard');
  await keyboard(0);
  await sizing(568, 320);
  await click(key);
  await keyboard(165);
  yield await outputFrame('small-landscape-keyboard');
  await keyboard(0);
  const sizes = (await messages()).filter(m => m.type === 'resize').map(m => m.size);
  assert.ok(new Set(sizes.map(s => s.cols)).size >= 3 && new Set(sizes.map(s => s.rows)).size >= 3);
  await sizing(390, 844);
  await click(list);
  await settle(run(1));
  assert.equal(await preview(() => window.terminalPreview.closed), 1);
  await click(run(4));
  await settle('.decision');
  assert.equal(await preview(() => new window.URLSearchParams(location.search).get('runId')), '00000000-0000-4000-8000-000000000109');
  yield await frame('command-request');
  await action('Run command');
  await settle(confirm);
  yield await frame('review-request');
  await action('Cancel');
  assert.equal(await preview(() => window.terminalPreview.writes.length), 0);

  const agreed = async label => {
    await action(label);
    await settle(confirm);
    await click(confirm);
    await capture.waitFor(() => !document.querySelector('.confirm'));
    await capture.settle();
  };
  await agreed('Run command');
  await settle(live);
  await capture.waitFor(() => document.querySelector('.banner')?.textContent.includes('Take over'));
  yield await frame('agent-controls');
  await agreed('Take over');
  await settle(key);
  await agreed('Hand back');
  assert.equal(await preview(css => !!document.querySelector(css), key), false);
  await click(list);
  await settle(run(1));
  await click(run(1));
  await settle(key);
  await click(controls);
  await action('Share with agent');
  await settle('[data-focus="session-101"]');
  await click('[data-focus="session-101"]');
  await settle('ex-phone-terminal-share .ph-stack button:first-child');
  yield await frame('sharing-choices');
  await click('ex-phone-terminal-share .ph-stack button:first-child');
  await settle(confirm);
  assert.match(await preview(() => document.querySelector('.confirm').textContent), /Retry failed payments/);
  await click(confirm);
  await settle(key);
  await capture.waitFor(() => document.querySelector('.banner')?.textContent.includes('Agent watching'));
  const beforeShareChange = await input();
  await action('Paste');
  await settle('ex-phone-terminal-text textarea');
  await capture.fill('ex-phone-terminal-text textarea', 'still private');
  await preview(() => {
    const state = window.terminalPreview;
    state.row.agent = { ...state.row.agent, handle: window.crypto.randomUUID(), sessionId: 102 };
    state.update();
  });
  await capture.waitFor(() => document.querySelector('ex-phone-terminal-text [role=alert]')?.textContent.includes('Sharing changed'));
  assert.ok(await preview(() => !!document.querySelector('ex-phone-terminal-text .choices button:last-child:disabled')));
  yield await frame('paste-access-changed');
  await action('Keep draft');
  await settle(key);
  await action('Draft');
  await settle('ex-phone-terminal-text textarea');
  assert.match(await preview(() => document.querySelector('ex-phone-terminal-text .ph-warning').textContent), /#102/);
  assert.equal(await preview(() => document.querySelector('ex-phone-terminal-text textarea').value), 'still private');
  assert.equal(await input(), beforeShareChange, 'a watcher change cannot submit the draft');
  await action('Clear');
  await action('Cancel');
  await settle(key);
  await agreed('Stop sharing');
  await settle(key);
  await click(key);
  await preview(() => { window.terminalPreview.dropReceipt = true; });
  await capture.cdp('Input.insertText', { text: 'z' });
  await capture.waitFor(() => document.querySelector('.receipt')?.textContent.includes('Sending'));
  const uncertain = await input();
  const through = await preview(() => {
    const state = window.terminalPreview;
    state.dropReceipt = false;
    state.disconnect();
    return state.after;
  });
  await capture.waitFor(() => document.querySelector('.warning')?.textContent.includes('Nothing was resent'));
  await capture.waitFor(offset => window.terminalPreview.views.at(-1)?.after === offset &&
    document.querySelector('.warning button:enabled'), through);
  assert.equal(await input(), uncertain, 'no input is replayed');
  yield await frame('check-uncertain-input');
  await action('Checked');
  await settle(key);
  await preview(() => window.terminalPreview.control(false));
  await settle('.banner');
  assert.equal(await preview(css => !!document.querySelector(css), key), false);
  yield await frame('focus-elsewhere');
  await action('Use here');
  await settle(key);
  await click(key);
  await preview(() => window.dispatchEvent(new window.Event('blur')));
  await capture.waitFor(() => document.querySelector('.banner')?.textContent.includes('background'));
  assert.equal(await preview(css => !!document.querySelector(css), key), false);
  await preview(() => window.dispatchEvent(new window.Event('focus')));
  await settle(key);
  assert.notEqual(await preview(() => document.activeElement?.getAttribute('aria-label')), 'Type in terminal');
  await preview(() => window.terminalPreview.snapshot('Restored terminal\r\n$ '));
  await capture.waitFor(() => document.querySelector('.xterm-accessibility-tree')?.textContent.includes('Restored terminal'));
  yield await outputFrame('restored');
  await preview(() => window.terminalPreview.print(Array.from({ length: 2100 }, (_, i) => 'check ' + (i + 1) + '\r\n').join('')));
  await capture.waitFor(() => window.terminalPreview.messages.at(-1)?.at === window.terminalPreview.after);
  const position = await preview(() => {
    const box = document.querySelector('.screen').getBoundingClientRect();
    return { x: box.x + 120, y: box.y + 120 };
  });
  for (const [type, y] of [['touchStart', 0], ['touchMove', 80], ['touchMove', 180], ['touchEnd', 0]]) {
    await capture.cdp('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] :
      [{ x: position.x, y: position.y + y }] });
  }
  await capture.waitFor(() => document.querySelector('.toolbar')?.textContent.includes('Latest'));
  yield await outputFrame('reading-history');
  await action('Latest');
  yield await outputFrame('latest');
  await click('button[aria-label="Output history and copy"]');
  await settle('ex-phone-terminal-text textarea[readonly]');
  const history = await preview(() => document.querySelector('ex-phone-terminal-text textarea').value);
  assert.ok(history.split('\n').length <= 2000 && history.length <= 256000);
  assert.ok(history.endsWith('check 2100') && !history.startsWith('check 1\n'));
  assert.match(await preview(() => document.querySelector('ex-phone-terminal-text').textContent), /Older lines were omitted/);
  await preview(() => window.terminalPreview.print('more output\r\n'));
  await capture.waitFor(() => window.terminalPreview.messages.at(-1)?.at === window.terminalPreview.after);
  assert.equal(await preview(() => document.querySelector('ex-phone-terminal-text textarea').value), history,
    'new output must not disturb a selection');
  await click(back);
  await settle(key);
  await click('.toolbar button.ph-link');
  await settle('ex-phone-terminal-text textarea');
  await capture.fill('ex-phone-terminal-text textarea', 'unfinished');
  const leaving = await preview(() => window.terminalPreview.closed);
  await capture.click('button[data-tab=desk]');
  await settle('ex-phone-desk');
  assert.equal(await preview(() => window.terminalPreview.closed), leaving + 1);
  await capture.click('button[data-tab=tools]');
  await settle(key);
  await action('Draft');
  await settle('ex-phone-terminal-text textarea');
  assert.equal(await preview(() => document.querySelector('ex-phone-terminal-text textarea').value), 'unfinished');
  assert.equal(await input(), uncertain);
  await action('Clear');
  await action('Cancel');
  await settle(key);
  await capture.component('ex-phone-demo', demo => demo.fixture.expire());
  await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-phone-demo')).fixture.opens > 1);
  await settle(key);
  assert.equal(await input(), uncertain, 'renewal does not send anything');
  await click(list);
  await settle(run(3));
  await click(run(3));
  await settle('.banner');
  yield await frame('failed-script');
  await sizing(320, 650);
  await click(controls);
  await preview(() => { window.terminalPreview.closeFailure = 'unsupported'; });
  await action('Close terminal');
  await settle(confirm);
  await capture.press('Tab');
  await capture.press('Tab');
  assert.ok(await preview(css => document.activeElement.matches(css), confirm));
  yield await frame('close-keyboard');
  await capture.press('Enter');
  await settle('.message[role=alert]');
  assert.match(await preview(() => document.querySelector('.message').textContent), /Update Elevenex/);
  yield await frame('close-unsupported');
  await click('.message .ph-link:enabled');
  await capture.theme('light');
  await preview(() => { window.terminalPreview.closeFailure = 'restart'; });
  await agreed('Close terminal');
  await settle('.ph-empty strong');
  assert.match(await preview(() => document.querySelector('.message').textContent), /review the new run/);
  yield await frame('close-restarted');
  await action('All terminals');
  await settle(run(3));
  await click(run(3));
  await settle('.banner');
  const replacement = await preview(() => location.search);
  assert.ok(!replacement.endsWith('000000000003'));
  await preview(() => { window.terminalPreview.closeFailure = null; });
  await sizing(390, 844);
  await capture.theme('dark');
  await agreed('Run again');
  await settle(key);
  assert.notEqual(await preview(() => location.search), replacement);
  await click(controls);
  await agreed('Close terminal');
  await settle(run(1));
  await click('[data-focus=script-0]');
  await settle(confirm);
  await click(confirm);
  await settle(key);
  const scriptRun = await preview(() => location.search);
  assert.equal(await preview(() => window.terminalPreview.row.title), 'test');
  await click(list);
  await settle('[data-focus=new-shell]');
  await agreed('New shell');
  await settle(key);
  assert.notEqual(await preview(() => location.search), scriptRun);
  await click(controls);
  await agreed('Interrupt');
  await settle(key);
  assert.deepEqual(await preview(() => window.terminalPreview.writes.map(resource =>
    resource.body.type ?? resource.body.script ?? 'shell')), [
    'decide', 'take-keyboard', 'hand-back', 'share', 'unshare', 'close', 'close',
    'rerun', 'close', 'test', 'shell', 'interrupt',
  ]);
  await action('Paste');
  await settle('ex-phone-terminal-text textarea');
  await capture.fill('ex-phone-terminal-text textarea', 'still local');
  await preview(() => {
    window.terminalPreview.row.generation = window.crypto.randomUUID();
    window.terminalPreview.update();
  });
  await settle('.ph-empty strong');
  assert.equal(await preview(css => !!document.querySelector(css), key), false);
  yield await frame('replaced-run');
  await preview(() => { window.terminalPreview.failList = true; });
  await action('All terminals');
  await settle('.ph-empty[role=alert]');
  yield await frame('inventory-error');
  await preview(() => { window.terminalPreview.failList = false; });
  await action('Try again');
  await settle(run(1));
  await click('.recovery summary');
  await settle('.recovery textarea');
  assert.equal(await preview(() => document.querySelector('.recovery textarea').value), 'still local');
  assert.equal(await input(), uncertain);
  await action('Select text');
  yield await frame('recover-draft');
  await action('Discard');
  await action('Discard draft');
  await capture.waitFor(() => !document.querySelector('.recovery'));
  assert.equal(await preview(() => window.terminalPreview.closed === window.terminalPreview.views.length), true);
}
