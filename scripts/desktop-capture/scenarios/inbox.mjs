import assert from 'node:assert/strict';

/** Production Inbox and task navigation on the isolated /inbox preview adapter. */
export default async function* (capture) {
  if (await capture.evaluate(() => location.pathname !== '/inbox')) {
    await capture.evaluate(() => { location.href = '/inbox'; });
  }
  const owner = (fn, input) => capture.component('ex-machine-workspace', fn, input);
  const scene = name => capture.component('ex-inbox-demo', (component, state) => component.fixture.scene(state), name);
  const editor = 'ex-inbox-composer textarea';
  const ready = () => capture.waitFor(() => document.querySelector('ex-inbox .choices button:not(:disabled)'));
  const settled = async () => {
    await capture.settle();
    await capture.waitFor(() => !document.querySelector('ex-inbox')?.getAnimations({ subtree: true }).some(animation =>
      animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity &&
      !animation.effect?.target?.closest('ex-toast, ex-skeleton')));
  };
  const page = async (label, selector) => {
    await capture.waitFor(css => document.querySelector(css), selector);
    await settled();
    assert.equal(await capture.evaluate(() => {
      const main = document.querySelector('ex-inbox main');
      return main.scrollWidth > main.clientWidth + 1 || document.body.scrollWidth > innerWidth + 1;
    }), false, 'The Inbox must fit its viewport');
    assert.ok(await capture.evaluate(() => document.querySelector('ex-session-chat')?.closest('[inert][hidden]') !== null),
      'An open task session must stay hidden and inert');
    assert.ok(await capture.evaluate(() => !matchMedia('(prefers-reduced-motion: reduce)').matches ||
      !document.querySelector('ex-inbox').getAnimations({ subtree: true }).some(animation => animation.playState === 'running')),
    'Reduced motion must suppress Inbox animation');
    return { name: label, inspect: ['ex-inbox', 'ex-inbox .paper', 'ex-inbox-composer', selector] };
  };
  await capture.viewport(1290, 840);
  await ready();
  await capture.theme('dark');
  await capture.waitFor(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await capture.component('ex-inbox-demo', c => c.fixture.commands.length), 0);
  yield await page('decision-dark', 'ex-inbox .choices');
  await capture.fill(editor, 'Keep the receipt simple.');
  await capture.click('[data-inbox-item="4"]');
  await capture.waitFor(() => document.querySelector('ex-inbox .delivery') && document.querySelector('ex-inbox-composer textarea')?.value === '');
  await capture.theme('light');
  await capture.waitFor(() => document.documentElement.dataset.theme === 'light');
  yield await page('result-light', 'ex-inbox .delivery');
  await capture.click('ex-inbox .snapshot summary');
  assert.match(await capture.evaluate(() => document.querySelector('ex-inbox .snapshot details[open] > code').textContent), /^[a-f0-9]{40}$/);
  await capture.click('ex-inbox .snapshot summary');
  await capture.click('ex-inbox .delivery .actions button:nth-child(2)');
  await capture.waitFor(() => document.activeElement?.matches('ex-inbox-composer textarea'));
  await capture.fill(editor, 'Also check the receipt on a narrow phone.');
  yield await page('revision-draft', 'ex-inbox-composer [aria-checked="true"]');
  await capture.click('[data-inbox-item="5"]');
  await capture.waitFor(() => document.querySelector('ex-inbox-composer textarea')?.value === 'Keep the receipt simple.');
  await capture.click('ex-inbox .history');
  yield await page('activity', 'ex-inbox-activity');
  await capture.click('ex-inbox .history');
  await capture.click('ex-inbox .crumb');
  await capture.waitFor(() => document.querySelector('[aria-label="Project controls"]'));
  yield await page('project', 'ex-inbox .summary');
  await capture.click('ex-inbox-sidebar .new');
  await capture.waitFor(() => document.activeElement?.matches('ex-inbox-composer textarea:not([readonly])'));
  yield await page('new-goal', 'ex-inbox .fields');
  await capture.click('ex-inbox-sidebar footer button:first-child');
  yield await page('main', 'ex-inbox .empty');
  await capture.fill(editor, 'Which projects need me?');
  await capture.click('ex-inbox-composer ex-dropdown button');
  await capture.waitFor(() => document.querySelectorAll('[role=menuitemradio]').length >= 5);
  yield await page('main-recipients', '[role=menuitemradio]');
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('[role=menuitemradio]'));
  await capture.click('[data-inbox-item="5"]');
  await ready();
  await capture.click('ex-inbox-controls [aria-label="Goal controls"]');
  await capture.waitFor(() => document.querySelector('[role="menu"] button.danger'));
  await capture.click('[role="menu"] button.danger');
  await capture.waitFor(() => document.activeElement?.closest('[role="alertdialog"]'));
  yield await page('confirm-stop', '[role="alertdialog"]');
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('[role="alertdialog"]'));
  await capture.component('ex-inbox-demo', component => { component.fixture.answerElsewhere = true; });
  await capture.fill(editor, 'Offer an account');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-inbox .message blockquote')?.textContent.includes('Should the receipt'));
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, editor), 'Offer an account');
  yield await page('late-answer', 'ex-inbox [role="alert"]');
  await capture.click('ex-inbox [aria-label="Dismiss error"]');
  await scene('roles');
  await owner(c => c.inbox.filter());
  await ready();
  await capture.click('ex-inbox .context .section-title:last-child > button:last-child');
  await capture.waitFor(() => !document.querySelector('ex-inbox') && document.querySelector('[data-open-inbox]'));
  assert.equal(await owner(c => c.store.selected()?.sessionId), 101);
  await capture.waitFor(() => !!document.activeElement?.closest('ex-machine-workspace'));
  yield { name: 'source-session', inspect: ['[data-open-inbox]', 'ex-workspace-task-header'] };
  await capture.click('[data-open-inbox]');
  await ready();
  await capture.click('[data-inbox-item="4"]');
  await capture.waitFor(() => document.querySelector('ex-inbox .snapshot button'));
  await capture.click('ex-inbox .snapshot button');
  await capture.waitFor(() => !document.querySelector('ex-inbox') && document.querySelector('ex-session-chat-review'));
  assert.equal(await owner(c => c.store.selected()?.sessionId), 103);
  assert.equal(await owner(c => c.panel()), 'changes');
  await capture.click('[data-open-inbox]');
  await capture.waitFor(() => document.querySelector('ex-inbox .delivery'));
  await capture.click('[data-inbox-item="5"]');
  await ready();
  await capture.reducedMotion(true);
  await capture.viewport(494, 730);
  yield await page('narrow-decision', 'ex-inbox .choices');
  await capture.click('ex-inbox [aria-label="Show Inbox"]');
  await capture.waitFor(() => document.activeElement?.matches('[data-inbox-item="5"]'));
  yield await page('narrow-list', '[data-inbox-item="5"]');
  await capture.press('j');
  await capture.waitFor(() => document.querySelector('ex-inbox .delivery'));
  await capture.hover('ex-inbox .author');
  await capture.theme('dark');
  await capture.waitFor(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await capture.evaluate(() => document.querySelector('ex-inbox .proof details').open), false);
  assert.equal(await capture.evaluate(() => document.querySelector('[data-inbox-item="4"] strong').textContent.includes('**')), false);
  yield await page('narrow-result', 'ex-inbox .delivery');
  await scene('held');
  await owner(c => c.inbox.showOutcome(3));
  await capture.waitFor(() => {
    const loading = document.querySelector('ex-inbox ex-skeleton');
    return loading && Number(getComputedStyle(loading).opacity) > 0;
  });
  yield await page('loading', 'ex-inbox ex-skeleton');
  await scene('failed');
  yield await page('error', 'ex-inbox [role="alert"]');
  await scene('recovery');
  await owner(c => c.inbox.filter());
  yield await page('recovery', 'ex-inbox .recovery');
  await scene('empty');
  await owner(c => c.inbox.filter());
  yield await page('empty', 'ex-inbox .empty');
  await capture.component('ex-inbox-demo', c => { c.fixture.rows.sessions = []; c.fixture.rows.tasks = []; });
  await owner(c => c.store.refresh());
  await owner(c => c.inbox.refresh());
  await capture.waitFor(() => document.querySelector('ex-inbox .empty')?.textContent.includes('Main needs a ready task'));
  assert.equal(await capture.evaluate(() => document.querySelector('ex-inbox .send').disabled), true);
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, editor), 'Which projects need me?');
  yield await page('no-ready-task', 'ex-inbox .empty');
  assert.equal(await capture.component('ex-inbox-demo', c => c.fixture.commands.length), 1, 'No reads or navigation launch work');
}
