import assert from 'node:assert/strict';

/** Run against the component preview through --url. */
export default async function* (capture) {
  const row = 'ex-lead-outline .lead-row .select[data-focus-key="lead:7"]';
  const badge = 'ex-lead-header .goal-completion';
  const composer = 'ex-lead-view ex-composer textarea';
  const goal = 'ex-lead-view .goal-row';
  const openLead = async (completion) => {
    await capture.evaluate(state => {
      location.href = '/leads-workspace?leads=on&completion=' + state;
    }, completion);
    await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-label')?.includes('Goal complete'), row);
    await capture.click(row);
    await capture.waitFor(selector => document.querySelector(selector)?.textContent?.includes('Goal complete'), badge);
    await capture.waitFor(selector => document.querySelector(selector + ':not(:read-only)'), composer);
  };

  await capture.viewport(1440, 900);
  await capture.theme('dark');
  await openLead('done');
  assert.equal(await capture.evaluate(selector => document.querySelector(selector)?.closest('.done'), row), null);
  await capture.waitFor(selector => document.querySelector(selector)?.textContent?.includes('stays open for follow-ups'), goal);
  await capture.fill(composer, 'Can you document the retry behavior?');
  assert.equal(await capture.evaluate(selector => document.activeElement?.matches(selector), composer), true);
  yield { name: 'dark-complete', inspect: [row, badge, goal, composer] };

  await capture.theme('light');
  await capture.reducedMotion(true);
  await openLead('follow-up');
  assert.match(await capture.evaluate(selector => document.querySelector(selector)?.textContent ?? '', badge), /Follow-up/);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector)?.querySelector('ex-lead-signal')?.getAttribute('data-kind'), row), 'running');
  yield { name: 'light-follow-up', inspect: [row, badge, composer] };

  await capture.viewport(780, 760);
  await capture.settle();
  assert.ok(await capture.evaluate(selector => {
    const element = document.querySelector(selector);
    const header = element.closest('header');
    const label = element.getBoundingClientRect(), title = header.querySelector('h1').getBoundingClientRect();
    return label.left >= title.right && label.right <= header.getBoundingClientRect().right && element.scrollWidth <= element.clientWidth;
  }, badge), 'The badge fits next to the title in the compact shell');
  yield { name: 'light-compact-follow-up', inspect: ['ex-lead-header', badge, composer] };

  // The sidebar contracts with the viewport. Exercise the stacked layout
  // below 300px of available header space as well as the compact desktop.
  await capture.viewport(560, 760);
  await capture.waitFor(selector => {
    const element = document.querySelector(selector);
    const badgeRect = element.getBoundingClientRect();
    const headerRect = element.closest('header').getBoundingClientRect();
    const titleRect = element.closest('header').querySelector('h1').getBoundingClientRect();
    return badgeRect.top >= titleRect.bottom && badgeRect.right <= headerRect.right && badgeRect.width > 0;
  }, badge);
  yield { name: 'light-narrow-follow-up', inspect: ['ex-lead-header', badge, composer] };
}
