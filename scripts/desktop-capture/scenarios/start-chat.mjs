import assert from 'node:assert/strict';

// The chat that every piece of work begins in, on the production window and a controlled engine:
// node scripts/desktop-capture/cli.mjs <this file> --url http://127.0.0.1:4310
const field = 'ex-start-chat textarea', message = 'Add dark mode to the landing page, and remember what people choose.';

export default async function* (capture) {
  const wait = (check, ...data) => capture.waitFor(check, ...data);
  const rest = time => new Promise(done => setTimeout(done, time));
  const engine = (change, data) => capture.component('ex-start-window', change, data);
  const shot = (name, metadata, inspect = []) => ({ name, selector: 'ex-start-demo', inspect: ['ex-start-chat', field, 'ex-start-chat .foot', ...inspect], metadata });
  /** Every open is a first one. The page loads again and remembers nothing, unless it is told to keep. */
  const open = async state => {
    await capture.evaluate(state => { window.leaving = true; location.href = '/start?standalone&state=' + state; }, state);
    await wait(() => !window.leaving && !!document.querySelector('ex-start-window'));
    await wait(field => document.activeElement?.matches(field), field);
  };
  const placed = () => wait(() => document.querySelector('ex-start-place button'));
  const noSideways = async () => assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll('ex-start-chat, ex-start-chat .session-composer, ex-start-chat ex-chat')]
    .filter(element => element.scrollWidth > element.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(element).overflowX)).map(element => element.className || element.localName)), []);

  await capture.viewport(1280, 860);
  const times = [];
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    // Before the machine answers, and without moving when it does.
    await open('connecting'); await capture.settle();
    const spot = () => capture.evaluate(field => { const { left, top, width } = document.querySelector(field).getBoundingClientRect(); return { left, top, width }; }, field);
    const before = await spot();
    assert.match(await capture.evaluate(() => document.querySelector('ex-start-chat .notice').textContent), /Connecting to This Mac/);
    yield shot(theme + '-connecting');
    await engine(window => window.fixture.ready()); await placed(); await rest(300);
    assert.deepEqual(await spot(), before, 'What loads behind the field must not move it');

    await open('many'); await placed(); await capture.settle(); await noSideways();
    yield shot(theme + '-many');
    // Find, pick and add, from the keyboard alone.
    await capture.evaluate(() => document.querySelector('ex-start-place button').focus());
    await enter(capture);
    await wait(() => document.activeElement?.matches('.menu .search input')); await rest(260);
    yield shot(theme + '-places', undefined, ['.menu']);
    await capture.cdp('Input.insertText', { text: 'service-141' });
    await wait(() => document.querySelectorAll('.menu .rows [role="option"]').length < 8); await rest(200);
    yield shot(theme + '-places-found', undefined, ['.menu']);
    await capture.fill('.menu .search input', 'https://example.com/team/analytics.git');
    await wait(() => document.querySelector('.cdk-overlay-container ex-folder-suggestions input')?.value.includes('analytics'));
    await wait(() => document.querySelector('[role="listbox"][aria-label^="Folders"] [role="option"]')); await rest(260);
    yield shot(theme + '-address', undefined, ['.menu']);
    await enter(capture);
    await wait(() => document.querySelector('ex-start-place')?.textContent.includes('Clones'));
    await wait(field => document.activeElement?.matches(field), field);

    // Enter shows the message at once. The conversation takes over under the same words.
    await open('many'); await placed(); await rest(200);
    await capture.fill(field, message);
    await watch(capture); await enter(capture);
    await wait(() => window.startWatch.shown); await rest(480);
    yield shot(theme + '-sent', undefined, ['ex-start-chat ex-message', 'ex-start-chat ex-turn']);
    await capture.fill(field, 'And put the switch in the footer');
    await wait(() => window.startWatch.over); await rest(700);
    const seen = await capture.evaluate(() => { window.startWatch.done = true; return window.startWatch; });
    assert.equal(seen.gaps, 0, 'The message is on screen in every frame');
    assert.ok(seen.step <= 40, `The message glides to its place, ${seen.step}px at most in a frame`);
    assert.equal(await capture.evaluate(() => document.querySelector('ex-session-chat textarea').value), 'And put the switch in the footer');
    assert.equal(await capture.evaluate(() => document.activeElement?.matches('ex-session-chat textarea')), true);
    assert.equal(await capture.component('ex-machine-workspace', workspace => workspace.leads.tab()), 'Conversation');
    times.push({ theme, enterToMessageMs: seen.shown - seen.pressed, messageFramesWatched: seen.frames, largestStepPx: seen.step });
    yield shot(theme + '-conversation', times.at(-1), ['ex-session-chat ex-message', 'ex-session-chat ex-turn']);

    await open('none'); await rest(250);
    assert.match(await capture.evaluate(() => document.querySelector('ex-start-place').textContent), /Looking for your repositories/);
    yield shot(theme + '-looking');
    await engine(window => window.fixture.starts.endSearch([]));
    await wait(() => document.querySelector('ex-start-place')?.textContent.includes('a new repository')); await capture.settle();
    yield shot(theme + '-none');

    await open('failed'); await placed(); await capture.fill(field, message); await enter(capture);
    await wait(() => document.querySelector('ex-start-chat ex-turn .error button')); await rest(500);
    assert.equal(await capture.evaluate(() => document.querySelector('ex-start-chat ex-message').textContent.trim()), message);
    yield shot(theme + '-failed', undefined, ['ex-start-chat ex-turn .error']);
  }

  await capture.theme('light');
  await open('cloning'); await placed();
  await capture.evaluate(() => document.querySelector('ex-start-place button').focus()); await enter(capture);
  await wait(() => document.activeElement?.matches('.menu .search input'));
  await capture.fill('.menu .search input', 'https://example.com/team/analytics.git');
  await wait(() => document.querySelector('[role="listbox"][aria-label^="Folders"] [role="option"]')); await enter(capture);
  await wait(field => document.activeElement?.matches(field), field);
  await capture.fill(field, 'Show me what this does'); await enter(capture);
  await wait(() => document.querySelector('ex-start-chat ex-turn')?.textContent.includes('Cloning analytics')); await rest(450);
  yield shot('cloning', undefined, ['ex-start-chat ex-turn']);
  await engine(window => window.fixture.cloned());
  await wait(() => !document.querySelector('ex-start-chat'));

  await open('offline'); await placed(); await engine(window => window.fixture.lose());
  await wait(() => document.querySelector('ex-start-chat .notice')?.textContent.includes('offline'));
  await capture.fill(field, message); await enter(capture);
  await wait(() => document.querySelector('ex-start-chat ex-turn')?.textContent.includes('Goes out when')); await rest(450);
  assert.equal(await engine(window => window.fixture.starts.requests.length), 0);
  yield shot('offline', undefined, ['ex-start-chat ex-turn']);
  await engine(window => window.fixture.ready());
  await wait(() => !document.querySelector('ex-start-chat'));

  await open('older'); await placed(); await capture.settle();
  yield shot('older-engine');
  await capture.fill(field, message); await enter(capture);
  await wait(() => !document.querySelector('ex-start-chat') && document.querySelector('ex-session-chat ex-message'));
  await rest(450);
  yield shot('older-engine-conversation');

  // A pasted picture goes along. The engine waits for it, and the line says how far it is.
  await open('many'); await placed();
  await capture.fill(field, 'Make the page look like this');
  await capture.evaluate(async field => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 200 }), paint = canvas.getContext('2d');
    paint.fillStyle = '#0f766e'; paint.fillRect(0, 0, 320, 200); paint.fillStyle = '#f0fdfa'; paint.fillRect(24, 24, 180, 28);
    const picture = await new Promise(done => canvas.toBlob(done, 'image/png')), data = new window.DataTransfer();
    data.items.add(new window.File([picture], 'sketch.png', { type: 'image/png' }));
    document.querySelector(field).dispatchEvent(new window.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, field);
  await wait(() => document.querySelector('ex-start-chat ex-composer .thumbnail')); await capture.settle();
  yield shot('picture', undefined, ['ex-start-chat ex-composer']);
  await capture.evaluate(field => document.querySelector(field).focus(), field); await enter(capture);
  await wait(() => document.querySelector('ex-start-chat ex-message img')); await rest(450);
  yield shot('picture-sent', undefined, ['ex-start-chat ex-message']);
  await wait(() => !document.querySelector('ex-start-chat'));
  assert.deepEqual(await engine(({ fixture: { starts } }) => starts.requests.map(request => request.files.map(file => file.name))), [['sketch.png']]);

  // The engine gives up after it had taken the message. The text comes back with one action.
  await open('many'); await placed(); await engine(window => { window.fixture.starts.pace = null; });
  await capture.fill(field, message); await enter(capture);
  await wait(() => document.querySelector('ex-session-chat ex-turn')); await engine(window => window.fixture.starts.fail('message'));
  await wait(() => !document.querySelector('ex-start-chat') && document.querySelector('ex-session-chat ex-turn .error button')); await rest(450);
  yield shot('given-up', undefined, ['ex-session-chat ex-turn .error']);
  await capture.click('ex-session-chat ex-turn .error button');
  await wait(text => document.querySelector('ex-session-chat textarea')?.value === text && !document.querySelector('ex-session-chat ex-message'), message);

  // Writing survives a reload, and so does a message that the machine has not taken.
  await open('connecting'); await capture.fill(field, message); await enter(capture);
  await wait(() => document.querySelector('ex-start-chat ex-message')); await rest(400); await capture.fill(field, 'And the footer'); await rest(300);
  await open('connecting&keep');
  await wait(() => document.querySelector('ex-start-chat ex-turn')?.textContent.includes('Goes out when')); await rest(200);
  assert.deepEqual(await capture.evaluate(field => [document.querySelector('ex-start-chat ex-message').textContent.trim(), document.querySelector(field).value], field), [message, 'And the footer']);
  yield shot('after-reload');

  // A reply that is lost is asked for again, and never makes a second task.
  await open('many'); await placed(); await engine(window => { window.fixture.starts.reply = 'lost'; });
  await capture.fill(field, message); await enter(capture);
  await wait(() => document.querySelector('ex-start-chat ex-turn')?.textContent.includes('Checking')); await rest(300);
  yield shot('lost-reply', undefined, ['ex-start-chat ex-turn']);
  await engine(window => window.fixture.starts.release());
  await wait(() => !document.querySelector('ex-start-chat'));
  assert.deepEqual(await engine(({ fixture: { starts } }) => [starts.receipts.size, new Set(starts.requests.map(request => request.requestId)).size]), [1, 1]);

  // Narrow, still and from the keyboard.
  await capture.viewport(640, 820); await capture.reducedMotion(true);
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme); await open('many'); await placed(); await capture.settle(); await noSideways();
    yield shot(theme + '-narrow');
    await capture.press('Tab'); await capture.press('Tab');
    yield shot(theme + '-narrow-keyboard', { focus: await capture.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent.trim()) });
    await capture.fill(field, message); await enter(capture);
    await wait(() => document.querySelector('ex-start-chat ex-message'));
    yield shot(theme + '-narrow-sent');
    await wait(() => !document.querySelector('ex-start-chat')); await capture.settle();
    yield shot(theme + '-narrow-conversation');
  }
  await capture.reducedMotion(false); await capture.viewport(1280, 860);

  // From the first frame of the page to a field that takes what is typed. Loading scripts is not part of it.
  await capture.theme('light');
  const opened = [];
  for (let run = 0; run < 3; run++) {
    await open('connecting');
    opened.push(await capture.evaluate(() => ({ windowToFocusMs: Math.round(window.startFocused - window.startMounted), pageToFocusMs: Math.round(window.startFocused) })));
  }
  yield shot('times', { opened, times });
}

// Native activation needs the text of Enter as well as its name.
async function enter(capture) {
  await capture.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
  await capture.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/** Follows the message from Enter until the real conversation has it, frame by frame. */
async function watch(capture) {
  await capture.evaluate(text => {
    const seen = window.startWatch = { pressed: 0, shown: 0, over: 0, frames: 0, gaps: 0, step: 0, done: false };
    window.addEventListener('keydown', event => { if (event.key === 'Enter') seen.pressed = performance.now(); }, { capture: true, once: true });
    let last;
    const frame = () => {
      if (seen.done) return;
      const now = performance.now();
      const shown = [...document.querySelectorAll('ex-start-chat ex-message, ex-session-chat ex-message, .send-flight')].filter(element => element.textContent.includes(text));
      const over = document.querySelector('ex-start-chat');
      // While the start view lies over the conversation, its copy is the one that is seen.
      const seenNow = (over ? shown.filter(element => over.contains(element) || element.matches('.send-flight')) : shown);
      if (seenNow.length && !seen.shown) seen.shown = now;
      if (seen.shown) {
        seen.frames++;
        if (!seenNow.length) seen.gaps++;
        const top = seenNow.find(element => !element.matches('.send-flight'))?.getBoundingClientRect().top;
        if (top !== undefined) { if (last !== undefined) seen.step = Math.max(seen.step, Math.round(Math.abs(top - last))); last = top; }
      }
      if (!over && seen.shown && !seen.over) seen.over = now;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, message);
}
