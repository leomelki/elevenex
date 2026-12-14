import assert from 'node:assert/strict';

const demo = 'ex-leads-workspace-demo';
const workspace = demo + ' > .window';
const overview = 'ex-workspace-overview';
const search = 'input[data-overview-search]';
const main = 'ex-lead-feed .main-pane';
const thread = 'ex-lead-feed .thread-pane';
const reply = thread + ' textarea';
const draft = 'Keep the original receipt number in the bank retry example.';
const row = key => '[data-overview-key="' + key + '"]';
const question = row('session:4102');
const result = row('session:301');
const replay = row('session:311');
const shot = (name, ...inspect) => ({ name, selector: workspace, inspect });

function readingPosition() {
  const viewport = document.querySelector('ex-lead-feed .thread-pane .viewport');
  const top = viewport.getBoundingClientRect().top;
  const first = [...viewport.querySelectorAll('article[data-message]')].find(item => item.getBoundingClientRect().bottom > top);
  const field = document.querySelector('ex-lead-feed .thread-pane textarea');
  return {
    message: first.dataset.message, offset: first.getBoundingClientRect().top - top,
    draft: field.value, from: field.selectionStart, to: field.selectionEnd, focused: field === document.activeElement,
  };
}

/**
 * Run against desktop:preview with --url http://127.0.0.1:4310.
 * The journey starts in /leads-workspace?leads=on&journey=1 on the normal
 * MachineWorkspace. Only the transport and sample data are supplied.
 * Run project-journey-edges.mjs separately for pagination and recovery.
 */
export default async function* (capture) {
  const show = selector => capture.waitFor(css => document.querySelector(css)?.getClientRects().length, selector);
  const focus = selector => capture.waitFor(css => document.activeElement?.matches(css), selector);
  const settle = async () => {
    await capture.settle();
    await capture.waitFor(() => document.getAnimations().every(animation =>
      !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
    await capture.settle();
  };
  const click = async selector => {
    await show(selector);
    await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'nearest' }), selector);
    await settle();
    await capture.click(selector);
  };
  const back = async () => {
    await click('ex-workspace-navigation button[aria-label="Go back"]');
    await show(overview);
    await settle();
  };
  const readCount = () => capture.component(demo, owner => owner.fixture.feed.reads.filter(read => read.rootId === 5).length);
  const watchFocus = () => capture.evaluate(() => {
    const input = document.activeElement;
    input.dataset.keptFocus = 'yes';
    input.addEventListener('blur', () => { delete input.dataset.keptFocus; }, { once: true });
  });
  const fit = async () => {
    await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
    await settle();
    assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll(
      'ex-app-shell, ex-workspace-overview, [data-overview-section], [data-overview-key], ex-lead-feed .viewport, ex-question-card',
    )].filter(element => element.clientWidth && element.scrollWidth > element.clientWidth + 2)
      .map(element => element.getAttribute('data-overview-key') || element.tagName)), [], 'No horizontal clipping');
  };

  await capture.theme('dark');
  await capture.viewport(1512, 960);
  await capture.reducedMotion(false);
  await capture.evaluate(() => { location.href = '/leads-workspace?leads=on&journey=1'; });
  await click('ex-lead-outline [data-focus-key="lead:7"]');
  await show(main + ' button.earlier');
  await settle();
  const hide = 'ex-lead-header [aria-label="Hide side panel"]';
  if (await capture.evaluate(css => !!document.querySelector(css), hide)) await click(hide);
  await click(main + ' button.earlier');
  await click(main + ' [data-reply="5"]');
  await focus(reply);
  await click(thread + ' button.earlier');
  await show(thread + ' article[data-message="6"]');
  await capture.evaluate(() => {
    const viewport = document.querySelector('ex-lead-feed .thread-pane .viewport');
    const anchor = viewport.querySelector('article[data-message="9"]');
    viewport.scrollTop += anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 8;
  });
  await capture.fill(reply, draft);
  for (let i = 0; i < 15; i++) await capture.press('ArrowLeft');
  for (let i = 0; i < 4; i++) await capture.press('ArrowLeft', 8);
  await fit();
  const saved = await capture.evaluate(readingPosition);
  assert.equal(saved.message, '9');
  assert.equal(saved.draft, draft);
  assert.ok(saved.focused && saved.from < saved.to && saved.to < draft.length);
  const reads = await readCount();
  const checkReturn = async () => {
    const restored = await capture.evaluate(readingPosition);
    assert.ok(Math.abs(saved.offset - restored.offset) <= 2,
      'Expected reply ' + saved.message + ' at ' + saved.offset + 'px, got ' + restored.message + ' at ' + restored.offset + 'px');
    assert.deepEqual({ ...restored, offset: saved.offset }, saved);
    assert.equal(await readCount(), reads, 'Restoring an old thread did not acknowledge a newer reply');
  };
  yield shot('dark-writing', thread, reply);
  await watchFocus();
  await capture.component(demo, owner => owner.fixture.startParcelCheck());
  await show('[data-session-id="321"] [data-status="running"]');
  await settle();
  assert.equal(await capture.evaluate(css => document.querySelector(css).dataset.keptFocus, reply), 'yes');
  assert.deepEqual(await capture.evaluate(readingPosition), saved, 'A remote worker update left the draft, selection and reading position intact');

  // The keyboard route must work mid-draft and must not read the conversation.
  await capture.press('o', process.platform === 'darwin' ? 12 : 10);
  await focus(search);
  await show(question);
  await show(result);
  await fit();
  const pages = await capture.component(demo, owner => owner.fixture.taskPages);
  assert.ok(pages.some(page => page.length === 20) && pages.every(page => !page.includes(41)), 'The nested question is outside the task window');
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-workspace-navigation [data-session-id="4102"]')), false);
  assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll('[data-overview-section="attention"] [data-overview-key]')]
    .map(item => item.dataset.overviewKey)), ['session:4102', 'decision:31', 'decision:32']);
  for (const id of [31, 32]) {
    assert.match(await capture.evaluate(css => document.querySelector(css).textContent, row('decision:' + id)), /Running/);
  }
  await show('[data-overview-section="progress"] ' + replay);
  await show('[data-overview-section="results"] ' + row('lead:7'));
  await show('[data-overview-section="results"] ' + row('lead:87'));
  yield shot('dark-overview', overview, search, question, result);

  await capture.press('ArrowDown');
  await focus(question);
  await capture.press('Enter');
  await show('ex-question-card fieldset');
  await fit();
  assert.ok(await capture.evaluate(() => document.activeElement.closest('ex-question-card') !== null ||
    (document.activeElement.closest('ex-session-chat') !== null && document.activeElement.contains(document.querySelector('ex-question-card')))));
  assert.match(await capture.evaluate(() => document.querySelector('ex-question-card legend').textContent), /Where should guests see the delivery date/);
  assert.match(await capture.evaluate(() => document.querySelector('ex-session-chat').textContent), /estimate when they pick a shipping method/);
  assert.equal(await capture.component(demo, owner => owner.fixture.sentChatActions.some(input => input.action.type === 'answer')), false);
  yield shot('dark-question', 'ex-question-card', 'ex-session-chat');
  await click('ex-question-card fieldset label:first-of-type');
  await capture.waitFor(() => !document.querySelector('ex-question-card fieldset'));
  const answers = await capture.component(demo, owner => owner.fixture.sentChatActions.filter(input => input.action.type === 'answer'));
  assert.equal(answers.length, 1);
  assert.equal(answers[0].sessionId, 4102);
  assert.equal(answers[0].action.id, 'guest-delivery');
  assert.deepEqual(answers[0].action.answers, { placement: ['Beside the shipping method'] });
  await back();
  await show('[data-overview-section="progress"] ' + question);
  assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll('[data-overview-section="progress"] [data-overview-key]')]
    .slice(0, 2).map(item => item.dataset.overviewKey)), ['session:4102', 'session:321'], 'Equal timestamps sort by descending numeric ID');
  await click(row('decision:31'));
  await show('ex-decision-queue ex-decision-card h3');
  await settle();
  assert.match(await capture.evaluate(() => document.querySelector('ex-decision-queue ex-decision-card h3').textContent), /Keep \/v1\/coupons for mobile 3.2/);
  assert.equal(await capture.component(demo, owner => owner.fixture.sentAnswers.length), 0);
  yield shot('dark-decision', 'ex-decision-queue', 'ex-decision-card');
  await back();
  await focus(row('decision:31'));

  // Watch for even transient loss of focus during the worker's revision.
  await capture.fill(search, 'Dispatch');
  await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
  await show('[data-overview-section="progress"] ' + replay);
  await watchFocus();
  await capture.component(demo, owner => owner.fixture.finishReplay());
  await show('[data-overview-section="results"] ' + replay);
  await fit();
  assert.ok(await capture.evaluate(() => document.activeElement.matches('input[data-overview-search]') &&
    document.activeElement.value === 'Dispatch' && document.activeElement.dataset.keptFocus === 'yes'));
  yield shot('dark-worker-finished', search, replay, result);
  await click(result);
  await capture.waitFor(() => document.querySelector('ex-session-chat')?.textContent.includes('All 36 timelines'));
  await fit();
  yield shot('dark-result', 'ex-session-chat');
  await back();
  assert.equal(await capture.evaluate(() => document.querySelector('input[data-overview-search]').value), 'Dispatch');
  await capture.fill(search, '');
  await show(row('lead:7'));
  await click('[data-overview-resume]');
  await show(thread + ' article[data-message="9"]');
  await fit();
  await checkReturn();
  yield shot('dark-resumed', thread, reply);
  await capture.press('o', process.platform === 'darwin' ? 12 : 10);
  await click(row('lead:7'));
  await show('#workspace-panel-changes ex-diff-review');
  await fit();
  assert.match(await capture.evaluate(() => document.querySelector('#workspace-panel-changes').textContent), /retry\.ts/);
  assert.equal(await capture.component(demo, owner => owner.fixture.sentAnswers.length), 0);
  yield shot('dark-review', '#workspace-panel-changes ex-diff-review');
  await back();
  await click(row('lead:87'));
  await capture.waitFor(css => document.querySelector(css)?.textContent.includes('focus now returns'), thread);
  await fit();
  yield shot('dark-public-thread', thread);
  await click('ex-lead-status button.disclosure');
  await show('ex-lead-status button[aria-expanded="true"]');
  await fit();
  const details = await capture.evaluate(() => document.querySelector('ex-lead-status .details').textContent);
  assert.match(details, /18 keyboard checks passed/);
  assert.match(details, /Follow-up in progress/);
  yield shot('dark-follow-up', 'ex-lead-status', thread);
  await back();
  // The branch review changed pane widths. Return through the sidebar as
  // well as Resume to catch scroll drift caused by hidden or resizing panes.
  await click('ex-lead-outline [data-focus-key="lead:7"]');
  await focus(reply);
  await fit();
  await checkReturn();

  await capture.reducedMotion(true);
  await capture.viewport(880, 780);
  await capture.press('o', process.platform === 'darwin' ? 12 : 10);
  await show(search);
  await fit();
  yield shot('dark-compact', overview, search, row('decision:32'));
  await click('[data-overview-resume]');
  await focus(reply);
  await fit();
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, reply), draft);
  yield shot('dark-compact-resume', thread, reply);
  await capture.theme('light');
  await capture.viewport(1360, 900);
  await capture.press('o', process.platform === 'darwin' ? 12 : 10);
  await show(search);
  await fit();
  yield shot('light-overview', overview, search);
}
