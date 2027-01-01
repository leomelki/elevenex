import assert from 'node:assert/strict';
import { codeFixture } from '../../../apps/renderer/preview/phone/code/code-fixture.ts';
import { installReport } from '../../../apps/renderer/preview/phone/viewers/reading/report.mjs';

export default async function* phoneContext(c) {
  const page = '.page:not([inert]) ';
  const composer = '[data-focus=composer]';
  const editor = '[data-focus=editor]';
  const thread = 'ex-phone-thread-choice [data-thread="101"]';
  const review = 'ex-phone-chat-incoming';
  const add = review + ' .ph-button';
  const reference = review + ' .reference';
  const back = 'header [aria-label="Back"]';
  const draft = 'Why retry this payment?';
  const wait = async selector => {
    await c.waitFor(css => !!document.querySelector(css), page + selector);
    await c.motion.finish();
    await c.settle();
  };
  const show = async selector => {
    await wait(selector);
    await c.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center' }), page + selector);
    await c.settle();
  };
  const click = async selector => {
    await show(selector + ':enabled');
    await c.click(page + selector);
  };
  const read = selector => c.evaluate(css => {
    const node = document.querySelector(css);
    return node.value ?? node.textContent;
  }, page + selector);
  const open = route => c.component('ex-phone-shell', (shell, route) => shell.nav.open(route), { taskId: 11, ...route });
  const frame = async name => {
    await c.settle();
    const metadata = await c.evaluate(page => {
      const current = document.querySelector(page);
      const visible = selector => [...current.querySelectorAll(selector)].filter(node =>
        !node.closest('[inert]') && node.checkVisibility() && node.offsetWidth);
      return {
        theme: document.documentElement.dataset.theme, width: innerWidth, font: getComputedStyle(document.documentElement).fontSize,
        reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
        focus: document.activeElement.dataset.focus ?? document.activeElement.getAttribute('aria-label') ?? document.activeElement.localName,
        small: visible('button,input,textarea').filter(el => el.offsetHeight < 44 || el.offsetWidth < 44).map(el => el.outerHTML.slice(0, 100)),
        // The unified patch bleeds through the content gutter to the edge of main.
        overflow: visible('main,.local .detail,.local,.ph-group:not(.detail)').filter(el =>
          el.scrollWidth > el.clientWidth + 1).map(el => el.className),
      };
    }, page);
    assert.deepEqual(metadata.small, [], name);
    assert.deepEqual(metadata.overflow, [], name);
    return { name, metadata, inspect: [page + 'button', page + 'main', page + 'textarea', page + '.detail'] };
  };
  await c.viewport(390, 844);
  await c.theme('light');
  await c.reducedMotion(false);
  await c.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await c.settle();
  await c.cdp('Network.enable');
  await c.cdp('Network.setBlockedURLs', { urls: ['*unsafe.invalid*'] });
  await c.evaluate(() => {
    window.history.pushState(null, '', '/phone/threads/11/101');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await wait(composer);
  await c.component('ex-phone', codeFixture);
  await c.component('ex-phone', installReport);
  await c.component('ex-phone', phone => {
    const { api, engine } = phone.connection;
    const actions = phone.contextActions = [];
    for (const key of ['sessionChatCommand', 'sessionChatUpload', 'workspaceSessionCreate']) {
      api[key] = async () => { actions.push(key); throw Error('Unexpected mutation'); };
    }
    const original = engine.threads.bind(engine);
    engine.threads = async (...args) => {
      const reply = await original(...args);
      if (reply.ok && reply.value.items.length) {
        const { session, task } = reply.value.items[0];
        reply.value.items = [...reply.value.items,
          { task: { ...task, id: 12 }, session: { ...session, taskId: 12, id: 102, name: 'Other task' } },
          { task, session: { ...session, id: 301, status: 'archived' } }];
      }
      return reply;
    };
  });
  await c.fill(page + composer, draft);
  await open({ screen: 'files', path: 'src/retry.ts' });
  await click('[data-focus=edit]');
  await wait(editor);
  const local = 'function retry() {\n  return retryNetwork();\n}';
  await c.fill(page + editor, local);
  await c.evaluate(css => {
    const input = document.querySelector(css);
    input.setSelectionRange(21, 43);
    input.dispatchEvent(new window.Event('select'));
  }, page + editor);
  await click('[data-focus=file-actions]');
  await wait('[data-focus=file-chat]');
  yield await frame('file-actions');
  await click('[data-focus=file-chat]');
  await wait(thread);
  assert.deepEqual(await c.evaluate(page => [...document.querySelectorAll(page + 'ex-phone-thread-choice [data-thread]')]
    .map(node => node.dataset.thread).sort(), page), ['101', '201']);
  await c.press('Tab');
  yield await frame('keyboard-choice');
  await c.press('Escape');
  await c.waitFor(() => document.activeElement.dataset.focus === 'file-chat');
  yield await frame('keyboard-return');
  await c.press('Enter');
  await wait('ex-phone-thread-choice');
  await click(thread);
  await wait(add + ':enabled');
  assert.match(await read(reference), /src\/retry.ts:2:3.*unsaved/);
  assert.doesNotMatch(await read(reference), /retryNetwork/);
  assert.ok((await read(review)).includes(draft));
  await click('[data-focus=excerpt]');
  assert.match(await read(reference), /retryNetwork/);
  yield await frame('unsaved-review');
  await click(add);
  await wait('[data-focus=review-reference]');
  assert.equal(await read(composer), draft);
  await click('[data-focus=review-reference]');
  await wait('textarea.reference');
  assert.match(await read('textarea.reference'), /retryNetwork/);
  await c.fill(page + 'textarea.reference', 'File src/retry.ts:2:3 (unsaved on phone)');
  await click(add);
  await click(back);
  await wait(editor);
  assert.equal(await read(editor), local);
  assert.deepEqual(await c.evaluate(css => {
    const el = document.querySelector(css);
    return [el.selectionStart, el.selectionEnd];
  }, page + editor), [21, 43]);
  yield await frame('back-to-work');
  await open({ screen: 'changes' });
  await click('[data-focus="diff-src/retry.ts"]');
  await wait('[data-focus^=ask-hunk]');
  yield await frame('diff');
  await click('[aria-label="Show lines above"]');
  await wait('.context .line');
  await click('[data-focus^=ask-hunk]');
  await wait(thread);
  await click(back);
  await wait('.context .line');
  await click('[data-focus^=ask-hunk]');
  await click(thread);
  await click('[aria-label="Back to source"]');
  await wait('.context .line');
  await click('[data-focus^=ask-hunk]');
  await click(thread);
  await wait(add + ':enabled');
  assert.ok((await read(reference)).includes('b'.repeat(64)));
  assert.match(await read(reference), /old 8, new 8–11/);
  await click('[data-focus=excerpt]');
  assert.match(await read(reference), /- {2}return charge/);
  yield await frame('hunk-review');
  await c.click('[data-tab=desk]');
  await c.click('[data-tab=threads]');
  await wait('[data-focus=review-reference]');
  assert.equal(await read(composer), draft);
  assert.equal(await c.evaluate(css => !!document.querySelector(css), page + review), false);
  await click('[data-focus=review-reference]');
  await wait('textarea.reference');
  assert.equal(await read('textarea.reference'), 'File src/retry.ts:2:3 (unsaved on phone)');
  await click(review + ' .danger');
  await wait('[aria-label="Send message"]:enabled');
  assert.equal(await read(composer), draft);
  await c.viewport(320, 640);
  await c.theme('dark');
  await c.reducedMotion(true);
  await c.evaluate(() => { document.documentElement.style.fontSize = '20px'; });
  await open({ screen: 'artefacts', id: 'search', revision: 6, page: 'notes/method.htm', part: 'runs' });
  await wait('article mark');
  await c.evaluate(css => { document.querySelector(css).scrollTop = 0; }, page + 'main');
  yield await frame('narrow-report');
  await c.evaluate(css => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector(css));
    const selected = document.getSelection();
    selected.removeAllRanges();
    selected.addRange(range);
  }, page + 'article p');
  await click('[data-focus=quote-chat]');
  await wait(thread);
  yield await frame('narrow-choice');
  await click(thread);
  await wait(add + ':enabled');
  assert.match(await read(reference), /elevenex-artefact:11\/search@6\?page=notes\/method.htm#runs/);
  assert.doesNotMatch(await read(reference), /median/);
  await click('[data-focus=excerpt]');
  assert.match(await read(reference), /median/);
  await show(reference);
  yield await frame('narrow-review');
  await show(add);
  yield await frame('narrow-confirm');
  await click(add);
  await wait('[data-focus=review-reference]');
  assert.equal(await read(composer), draft);
  yield await frame('narrow-staged');
  await click(back);
  await wait('article mark');
  assert.match(await read('article mark'), /Five runs/);
  assert.deepEqual(await c.component('ex-phone', phone => [phone.contextActions, phone.codeTrial.edits,
    phone.codeTrial.git, phone.readingTrial.copied]), [[], [], [], []]);
  assert.equal(await c.evaluate(() => !!window.reportRan || performance.getEntriesByType('resource').some(item =>
    item.name.includes('unsafe.invalid')) || /retryNetwork|median search time/.test(JSON.stringify([window.history.state, window.localStorage]))), false);
}
