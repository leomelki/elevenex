import assert from 'node:assert/strict';

/** Companion to project-journey.mjs. Use the same desktop:preview origin. */
export default async function* (capture) {
  const demo = 'ex-leads-workspace-demo';
  const selector = demo + ' > .window';
  const overview = 'ex-workspace-overview';
  const entry = 'ex-workspace-navigation button[aria-label="Overview"]';
  const search = 'input[data-overview-search]';
  const row = key => '[data-overview-key="' + key + '"]';
  const show = css => capture.waitFor(target => document.querySelector(target)?.getClientRects().length, css);
  const scene = async value => {
    await capture.evaluate(scene => { location.href = '/leads-workspace?leads=on' + (scene ? '&journey=' + scene : ''); }, value);
    await show(entry + ':enabled');
    await capture.settle();
  };
  const open = async value => {
    await scene(value);
    await capture.click(entry);
    await show(search);
  };
  const shot = async name => {
    await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
    await capture.settle();
    assert.ok(await capture.evaluate(() => [...document.querySelectorAll('ex-workspace-overview, [data-overview-key], [data-overview-section]')]
      .every(item => item.scrollWidth <= item.clientWidth + 2)), 'Overview fits at compact width');
    return { name, selector, inspect: [overview, search, entry] };
  };

  await capture.theme('dark');
  await capture.reducedMotion(true);
  await capture.viewport(860, 760);
  await scene('1');
  const palette = '[role="dialog"] input[role="combobox"]';
  await capture.press('k', process.platform === 'darwin' ? 4 : 2);
  await show(palette);
  await capture.fill(palette, 'Overview');
  await capture.waitFor(() => document.querySelector('[role="option"][aria-selected="true"]')?.textContent.includes('Overview'));
  await capture.press('Enter');
  await show(search);
  await show(row('session:4102'));
  await capture.waitFor(css => document.activeElement.matches(css), search);
  await capture.press('ArrowDown');
  await capture.waitFor(css => document.activeElement.matches(css), row('session:4102'));
  await capture.press('End');
  await capture.waitFor(() => document.activeElement.closest('[data-overview-section]')?.dataset.overviewSection === 'recent');
  await capture.press('Home');
  await capture.waitFor(css => document.activeElement.matches(css), row('session:4102'));
  yield await shot('dark-compact-questions');

  const more = '[data-overview-section="recent"] [data-overview-more]';
  await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center' }), more);
  await capture.settle();
  await capture.click(more);
  await show('[data-overview-next]:enabled');
  await capture.click('[data-overview-next]');
  await show(row('task:125'));
  assert.ok(await capture.component(demo, owner => owner.fixture.overviewQueries.some(input => input.section === 'recent' && !!input.cursor)));
  yield await shot('dark-compact-long-title');
  await capture.click('[data-overview-previous]');
  await show('[data-overview-previous]:disabled');
  await capture.click('[data-overview-all]');
  await show(row('session:4102'));
  await capture.fill(search, 'pickup locations on mobile');
  await show(row('task:125'));
  assert.ok(await capture.component(demo, owner => owner.fixture.overviewQueries.some(input => input.query === 'pickup locations on mobile' && !input.cursor)));
  await capture.press('Escape');
  await show(row('session:4102'));
  await capture.click('[data-overview-project] button.trigger');
  await show('[role="menuitemradio"]');
  await capture.press('End');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('[data-overview-project]')?.textContent.includes('Dispatch') &&
    !!document.querySelector('[data-overview-key]') &&
    [...document.querySelectorAll('[data-overview-key]')].every(item => item.dataset.projectId === '3'));
  yield await shot('dark-dispatch');

  await open('decisions');
  await show(row('decision:31'));
  await capture.click('[data-overview-section="attention"] [data-overview-more]');
  await show('[data-overview-next]:enabled');
  await capture.click('[data-overview-next]');
  await show(row('decision:1021'));
  await capture.click('[data-overview-next]');
  await show(row('task:100'));
  assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll('[data-overview-section="attention"] [data-overview-key]')]
    .map(item => item.dataset.overviewKey)), ['decision:1045', 'decision:1046', 'decision:1047', 'decision:1048', 'decision:1049', 'task:100'],
  'The oldest setup failure stays below all actionable questions, even on the last page');
  await capture.click('[data-overview-all]');
  await show(row('decision:31'));
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-workspace-navigation [data-needs-you-key="decision:31"]')), false);
  await capture.click(row('decision:31'));
  await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card h3')?.textContent.includes('Keep /v1/coupons'));
  assert.equal(await capture.component(demo, owner => owner.fixture.sentAnswers.length), 0);
  yield await shot('dark-paged-decision');

  await open('error');
  await show(overview + ' [role="alert"] button');
  yield await shot('dark-error');
  await capture.component(demo, owner => { owner.fixture.overviewState = 'ready'; });
  await capture.click(overview + ' [role="alert"] button');
  await show(row('decision:32'));
  await capture.click(row('decision:32'));
  await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card h3')?.textContent.includes('#1931'));
  assert.equal(await capture.component(demo, owner => owner.fixture.sentAnswers.length), 0, 'Opening an approval never submits it');
  yield await shot('dark-approval');
  await capture.theme('light');
  await open('empty');
  await show(overview + ' .empty');
  yield await shot('light-empty');
  await open('');
  await capture.waitFor(css => document.querySelector(css)?.textContent.includes('Only loaded work'), overview);
  await show('[data-overview-key]');
  assert.match(await capture.evaluate(css => document.querySelector(css)?.textContent ?? '', row('decision:31')), /Running/);
  yield await shot('light-legacy');
}
