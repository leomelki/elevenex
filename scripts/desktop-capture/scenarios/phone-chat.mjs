import assert from 'node:assert/strict';
import { installChatCapture } from '../../../apps/renderer/preview/phone/chat/capture.mjs';

/** Always target the development component gallery. See phone/chat/README.md. */
export default async function* phoneChat(capture) {
  const page = '.page:not([inert]) ex-phone-chat';
  const compose = page + ' [data-focus=composer]';
  const wait = css => capture.waitFor(selector => !!document.querySelector(selector), css);
  const scene = (name, data) => capture.component('ex-phone-demo', (demo, operation) => demo.chatScene(operation), { name, data });
  const click = async css => {
    await wait(css);
    await capture.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: 'nearest', inline: 'nearest' }), css);
    await capture.settle();
    await capture.waitFor(selector => {
      const field = document.querySelector(selector);
      if (!field || field.matches(':disabled')) return false;
      const rect = field.getBoundingClientRect();
      return field.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }, css);
    await capture.click(css);
  };
  const button = async (label, root = '.local') => {
    const css = await capture.evaluate((name, area) => {
      const current = document.querySelector(area);
      const buttons = Array.from(current.querySelectorAll('button')).filter(element =>
        element.getAttribute('aria-label') === name || element.textContent.trim() === name);
      if (buttons.length !== 1) throw Error('Expected one ' + name + ' in ' + current.innerText.slice(0, 400));
      const path = [];
      for (let el = buttons[0]; el !== current; el = el.parentElement) {
        path.unshift(el.localName + ':nth-child(' + (Array.from(el.parentElement.children).indexOf(el) + 1) + ')');
      }
      return area + ' > ' + path.join(' > ');
    }, label, root);
    await click(css);
  };
  const back = async () => {
    await click('.local [aria-label="Back to conversation"]');
    await capture.waitFor(() => !document.querySelector('.local'));
  };
  const resize = async (width, height) => {
    await capture.viewport(width, height);
    await capture.waitFor((w, h) => {
      const rect = document.querySelector('ex-phone').getBoundingClientRect();
      return Math.abs(rect.width - w) < 1 && Math.abs(rect.height - h) < 1;
    }, width, height);
    await capture.settle();
  };
  const frame = async (name, finish = true) => {
    if (finish) await capture.motion.finish();
    await capture.settle();
    const layout = await capture.evaluate(container => {
      const current = document.querySelector(container);
      const show = selector => [...current.querySelectorAll(selector)].filter(el => !el.closest('[inert]') && el.getBoundingClientRect().width);
      const tiny = show('button,input,textarea,select,a').map(el => {
        const { width, height } = el.getBoundingClientRect();
        return [el.getAttribute('aria-label') || el.textContent.trim().slice(0, 35), width, height];
      }).filter(([, w, h]) => w < 43.9 || h < 43.9);
      const clipped = [document.body, ...show('header,main,.local,.detail,.compose,.meta,.notices,.messages')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.localName, el.className, el.scrollWidth, el.clientWidth]);
      const focus = document.activeElement;
      return { tiny, clipped, theme: document.documentElement.dataset.theme, width: innerWidth, height: innerHeight,
        focus: focus?.getAttribute('aria-label') || focus?.dataset.focus || focus?.localName,
        screen: current.querySelector('.local .detail')?.getAttribute('aria-label') || 'Transcript' };
    }, page);
    assert.deepEqual(layout.tiny, [], 'Small touch targets at ' + name);
    assert.deepEqual(layout.clipped, [], 'Horizontal overflow at ' + name);
    return { name, metadata: layout, inspect: [page, compose, page + ' main', page + ' .local .detail', page + ' .meta', 'ex-phone-shell nav'] };
  };

  await capture.theme('light');
  await capture.reducedMotion(false);
  await capture.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await capture.settle();
  await capture.evaluate(() => {
    window.history.pushState(null, '', '/phone');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await capture.waitFor(() => document.querySelector('[data-tab=threads]') && !document.activeViewTransition);
  await resize(390, 844);
  await click('[data-tab=threads]');
  await wait('[data-thread="101"]');
  await capture.motion.finish();
  await capture.component('ex-phone-demo', installChatCapture);
  await click('[data-thread="101"]');
  await wait(page + ' ex-markdown-code button');
  await wait(page + ' [aria-label="Send message"]');
  yield await frame('rich-turn');

  await click('ex-markdown-code button');
  assert.match((await scene('status')).clipboard[0], /await retryOnce/);
  await click('[data-focus=work-p1]');
  await wait('ex-phone-chat-step button');
  await click('ex-phone-chat-step button');
  await capture.waitFor(() => document.querySelector('.local .detail')?.innerText.includes('34 tests passed'));
  yield await frame('tool');
  await back();
  await click('[data-focus=changes-p1]');
  const file = 'ex-phone-chat-changes .ph-line:first-child';
  await click(file);
  await wait('.patch');
  await click('[aria-label="Wrap lines"]');
  yield await frame('turn-changes');
  await button('All files');
  await scene('changeError', true);
  await click(file);
  await wait('.local [role=alert]');
  yield await frame('revision-error');
  await back();
  await scene('changeError', false);
  await click('[data-focus=actions-p1]');
  await button('Edit message');
  await wait('.local textarea');
  await capture.fill('.local textarea', 'Retry only on a timeout.');
  yield await frame('edit-prompt');
  await back();
  await click('[data-focus=actions-p1]');
  await button('New chat from this prompt');
  yield await frame('new-conversation');
  await back();
  await click('[data-focus=agent]');
  await wait('.local select[aria-label=Model]');
  yield await frame('agent-settings');
  await click('ex-phone-chat-settings > .ph-stack > button');
  await wait('ex-phone-chat-presets');
  yield await frame('presets');
  await back();
  await scene('work');
  await click('[data-focus=agents]');
  yield await frame('running-agents');
  await button('Inspect');
  await wait('ex-phone-chat-agents ex-markdown');
  assert.ok(await capture.evaluate(() => document.querySelector('ex-phone-chat-agents ex-markdown').textContent.includes('Timeouts retry')));
  yield await frame('agent-history');
  await back();
  await scene('media');
  await wait('[aria-label="Enlarge Retry outcomes"]');
  yield await frame('recorded-media');
  await click('[aria-label="Enlarge Retry outcomes"]');
  await wait('.local img');
  await button('Zoom in');
  yield await frame('inspecting-media');
  await button('Fit to screen');
  await back();
  await scene('empty');
  await wait('[aria-label="Send message"]');
  yield await frame('empty-conversation');


  await capture.theme('dark');
  await resize(320, 568);
  await capture.motion.freeze();
  await click('[data-focus=mode]');
  await capture.motion.seek(65);
  await capture.waitFor(() => document.activeElement?.textContent === 'Mode and permissions');
  yield await frame('mode-interrupted', false);
  await capture.press('Escape');
  await capture.motion.finish();
  await capture.motion.play();
  await capture.waitFor(() => !document.querySelector('.local') && document.activeElement?.dataset.focus === 'mode');
  await click(compose);
  await capture.cdp('Input.imeSetComposition', { text: '確認', selectionStart: 2, selectionEnd: 2 });
  await capture.waitFor(selector => document.querySelector(selector)?.value === '確認' &&
    document.querySelector('[aria-label="Send message"]')?.disabled, compose);
  yield await frame('composition');
  await capture.cdp('Input.insertText', { text: '確認して' });
  await capture.waitFor(selector => document.querySelector(selector)?.value === '確認して' &&
    document.querySelector('[aria-label="Send message"]:enabled'), compose);
  await scene('queue');
  await wait('[aria-label="Queue message"]:enabled');
  // Change intent while a real pointer is down. Releasing it must not send.
  const point = await capture.evaluate(() => {
    const rect = document.querySelector('[aria-label="Queue message"]').getBoundingClientRect();
    return { x: rect.right - 20, y: rect.y + rect.height / 2 };
  });
  await capture.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
  await scene('start');
  await wait('[aria-label="Send message"]:enabled');
  await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
  await capture.settle();
  assert.equal((await scene('status')).commands.length, 0);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).value, compose), '確認して');
  await scene('queue');
  await wait('[aria-label="Queue message"]');
  await capture.fill(compose, 'Keep the same payment key.');
  await wait('[aria-label="Steer now"]');
  const keyboard = async height => {
    await capture.evaluate(value => {
      if (value) Object.defineProperty(window.visualViewport, 'height', { configurable: true, value });
      else delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new window.Event('resize'));
    }, height);
    await capture.waitFor(value => document.querySelector('ex-phone')?.classList.contains('keyboard') === !!value, height);
  };
  await keyboard(316);
  yield await frame('keyboard-queue-steer');
  await keyboard(0);
  await click('[aria-label="Queue message"]');
  await capture.waitFor(selector => !document.querySelector(selector).value, compose);
  await click('[data-focus=queue]');
  await click('[aria-label="Move message 1 down"]:enabled');
  await capture.waitFor(() => document.querySelector('.queued p')?.textContent.includes('Check the retry'));
  yield await frame('queue-reordered');
  await button('Edit', '.queued:first-child');
  await wait('.local textarea');
  await capture.fill('.local textarea', 'Check the timeout first.');
  yield await frame('queue-edit');
  await button('Remove and move to draft');
  await capture.waitFor(selector => !document.querySelector('.local') && document.querySelector(selector).value === 'Check the timeout first.', compose);
  await click('[aria-label="Steer now"]');
  await click('[aria-label="Stop turn"]:enabled');
  await button('Stop this turn');
  await wait('[data-focus=queue]');
  await click('[data-focus=queue]');
  await wait('.local [variant=primary]');
  yield await frame('paused-queue');
  await button('Resume queue');
  if (await capture.evaluate(() => !!document.querySelector('.local'))) await back();
  const status = await scene('status');
  const sends = status.commands.filter(command => command.type === 'send');
  assert.deepEqual(sends.map(command => [command.text, command.queue]), [
    ['Keep the same payment key.', true], ['Check the timeout first.', false],
  ]);
  assert.equal(status.commands.filter(command => command.type === 'resume-queue').length, 1);
  await scene('start');
  await scene('state', { undelivered: [{ id: 'uncertain', text: 'Write the release notes.',
    state: 'unconfirmed', reason: 'Connection closed before the agent replied.' }] });
  await click('[data-focus=queue]');
  await button('Send again…');
  yield await frame('uncertain');
  await button('Cancel');
  await back();
  assert.equal((await scene('status')).commands.length, status.commands.length);

  // The host spends one preview budget on failed deliveries, then the queue.
  await scene('state', {
    undelivered: Array.from({ length: 4 }, (_, index) => ({
      id: 'old-' + index, state: 'failed', text: 'Archived test report. '.repeat(3100).slice(0, 64000), reason: 'Connection closed',
    })),
    queue: [{ id: 'partial', text: 'Review the complete billing report. '.repeat(30).slice(0, 1000) }],
  });
  await click('[data-focus=queue]');
  await wait('.queued');
  await capture.evaluate(() => document.querySelector('.queued').scrollIntoView({ block: 'end' }));
  assert.ok(await capture.evaluate(() => {
    const row = document.querySelector('.queued');
    return row.innerText.includes('Preview may be shortened') && ![...row.querySelectorAll('button')].some(el => el.textContent.trim() === 'Edit');
  }));
  yield await frame('shortened-queue');
  await back();

  const plan = { id: 'plan', title: 'Review plan', description: 'Check the next steps before coding.', allowAlways: false,
    input: JSON.stringify({ plan: '1. Keep the payment key.\n2. Retry only after a timeout.\n3. Run **all billing tests**.' }) };
  await scene('start');
  await scene('state', { phase: 'waiting', permission: plan });
  await click('[data-focus=review-request]');
  await wait('ex-phone-chat-decision ex-markdown');
  yield await frame('plan');
  await scene('state', { permission: { ...plan, id: 'another', title: 'Run tests?', input: 'pnpm test retry' } });
  await wait('ex-phone-chat-decision [role=alert]');
  yield await frame('stale-decision');
  await back();
  const ask = { id: 'choose', message: 'What should I test?', url: null,
    questions: [{ id: 'cases', question: 'Choose cases to cover', multiple: true,
      options: [{ label: 'Slow network', detail: 'Keep the same payment key' }, { label: 'Declined card', detail: 'Never retry' }] }] };
  await scene('state', { question: ask, permission: null });
  await click('[data-focus=review-request]');
  await click('ex-phone-chat-decision .ph-line:first-child');
  await capture.fill('.local textarea', 'Include airplane mode.');
  yield await frame('question');
  await button('Send answer');
  await wait('ex-phone-chat-decision [role=status]');
  assert.equal((await scene('status')).commands.filter(action => action.type === 'answer').length, 1);
  await back();

  await scene('start');
  await capture.fill(compose, '/re');
  await click('[data-focus=suggest]');
  await wait('ex-phone-chat-context .ph-line');
  yield await frame('commands');
  await click('ex-phone-chat-context .ph-line');
  await capture.waitFor(selector => document.activeElement?.matches(selector) && document.activeElement.value === '$review ', compose);
  await capture.fill(compose, '$review @');
  await click('[data-focus=suggest]');
  await wait('ex-phone-chat-context .ph-line');
  yield await frame('mentions');
  await click('ex-phone-chat-context .ph-line:first-child');
  await wait('[data-focus=add] .count');
  await click('[data-focus=add]');
  await wait('.local input[type=file]');
  await scene('uploadError', true);
  // Exercise native elements and FileLists entirely inside the disposable
  // document. Suppress the actual OS dialogs and never read the host clipboard.
  const choose = async (label, photo) => {
    const selector = 'ex-phone-chat-context input[type=file]' + (photo ? '[accept]' : ':not([accept])');
    await capture.evaluate(css => document.querySelector(css).addEventListener('click', event => event.preventDefault(), { once: true }), selector);
    await button(label);
    await capture.evaluate((css, image) => {
      const field = document.querySelector(css);
      const files = new window.DataTransfer();
      const pixel = window.atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=');
      files.items.add(image ? new window.File([window.Uint8Array.from(pixel, ch => ch.charCodeAt(0))], 'retry.png', { type: 'image/png' }) :
        new window.File(['Billing notes.'], 'review-notes.md', { type: 'text/markdown' }));
      field.files = files.files;
      field.dispatchEvent(new window.Event('change', { bubbles: true }));
    }, selector, photo);
  };
  await choose('Attach files', false);
  await wait('.picked .ph-error');
  yield await frame('upload-failure');
  await scene('uploadError', false);
  await button('Retry');
  await choose('PhotosPNG, JPEG, GIF or WebP', true);
  await capture.waitFor(() => [...document.querySelectorAll('.picked small')].filter(el => el.textContent === 'Uploaded').length === 2);
  assert.deepEqual((await scene('status')).uploads, ['review-notes.md', 'review-notes.md', 'retry.png']);
  await capture.evaluate(() => { document.querySelector('.local .detail').scrollTop = 0; });
  yield await frame('context');
  await button('Done');
  await capture.waitFor(selector => document.activeElement?.matches(selector), compose);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).value, compose), '$review ');
  await capture.reducedMotion(true);
  await resize(700, 320);
  await capture.fill(compose, 'Leave the checkout unchanged.');
  await capture.press('Enter');
  await capture.waitFor(selector => document.querySelector(selector)?.value.endsWith('\n'), compose);
  yield await frame('landscape-multiline');
  await keyboard(162);
  await capture.waitFor(selector => {
    const field = document.querySelector(selector);
    return field.getBoundingClientRect().bottom <= 162 && field.getBoundingClientRect().top >= 0;
  }, compose);
  yield await frame('short-landscape-keyboard');
  await keyboard(0);
  assert.equal((await scene('status')).commands.filter(action => action.type === 'send').length, 2);

  await resize(390, 844);
  await capture.theme('light');
  await scene('history');
  const end = () => capture.waitFor(() => {
    const area = document.querySelector('ex-phone-chat main');
    return area.scrollHeight > area.clientHeight && area.scrollHeight - area.clientHeight - area.scrollTop <= 1;
  });
  const position = () => capture.evaluate(() => document.querySelector('[data-turn="prompt-14"]').getBoundingClientRect().top);
  await end();
  await scene('delta', '\n\nI am rerunning the timeout cases. '.repeat(5));
  await end();
  yield await frame('stream-follow');
  await capture.evaluate(() => document.querySelector('[data-turn="prompt-14"]').scrollIntoView({ block: 'start' }));
  await wait('ex-phone-chat .jump');
  await capture.settle();
  const top = await position();
  await scene('earlier');
  await wait('[data-turn="prompt-1"]');
  await capture.settle();
  assert.ok(Math.abs((await position()) - top) <= 1, 'Loading older messages shifted the reader');
  await scene('delta', '\n\nThe timeout cases passed.');
  await capture.settle();
  assert.ok(Math.abs((await position()) - top) <= 1, 'Live output stole the reading position');
  yield await frame('earlier-history');
  await click('ex-phone-chat .jump');
  await end();
  await scene('state', { phase: 'idle', canInterrupt: false });
  await click('[data-focus=history]');
  await capture.fill('.local input', 'Case 12 ');
  await capture.waitFor(() => document.querySelectorAll('.local .ph-line').length === 1);
  yield await frame('search-history');
  await click('.local .ph-line');
  await capture.waitFor(() => document.activeElement?.dataset.turn === 'prompt-12');
  await capture.settle();
  const place = await capture.evaluate(() => document.activeElement.getBoundingClientRect().top);
  assert.ok(place > 0 && place < 160, 'Jump missed the selected turn');
  yield await frame('jump-to-message');
  await click('ex-phone-chat .jump');
  await end();
  await click('[data-focus=agent]');
  await capture.press('Escape');
  await capture.waitFor(() => document.activeElement?.dataset.focus === 'agent' && !document.querySelector('.local'));
  await capture.press('Tab');
  yield await frame('keyboard-focus');
  assert.equal((await scene('status')).commands.filter(action => action.type === 'send').length, 2);
}
