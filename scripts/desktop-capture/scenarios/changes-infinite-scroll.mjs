import assert from 'node:assert/strict';

// The standalone branch fixture has 126 files in two real metadata windows.
export default async function* (capture) {
  await capture.viewport(1120, 800);
  // Run with --url pointing to the component preview's /review-window route.
  await capture.waitFor(() => document.querySelector('ex-review-window .line'));
  await capture.evaluate(() => { document.querySelector('nav[aria-label="Component preview"]').style.display = 'none'; });
  const first = '[data-index="0"]', last = '[data-index="125"]';
  const list = 'ex-diff-review aside [role="listbox"]';
  const progress = text => capture.waitFor(text => document.querySelector('.progress')?.textContent.includes(text), text);
  const rows = () => capture.evaluate(() => ({
    cards: document.querySelectorAll('ex-diff-review ex-diff-file').length,
    options: document.querySelectorAll('ex-diff-review aside [role="option"]').length,
  }));
  await progress('0 of 126 viewed');
  await capture.click(first + ' .viewed');
  await progress('1 of 126 viewed');
  await capture.evaluate(selector => document.querySelector(selector).focus(), list);
  await capture.press('End');
  await capture.waitFor(() => document.querySelector('[data-index="125"] .line') &&
    document.querySelector('aside [aria-selected="true"]')?.title.endsWith('retry-120.spec.ts'));
  await capture.click(last + ' .viewed');
  await progress('2 of 126 viewed');
  // Cross the old 100-file boundary with ordinary wheel input in the diff.
  await capture.component('ex-diff-review', review => review.goTo('tests/payments/cases/retry-093.spec.ts'));
  await capture.waitFor(() => document.querySelector('[data-index="98"] .line') && document.querySelector('[data-index="100"] .line'));
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.settle();
    const mounted = await rows();
    assert.ok(mounted.cards < 20 && mounted.options < 60, JSON.stringify(mounted));
    yield { name: theme + '-continuous-review', metadata: mounted, inspect: ['.progress', '.scroller', '[data-index="100"]'] };
  }
  const point = await capture.evaluate(() => {
    const rect = document.querySelector('.scroller').getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  });
  await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: 880 });
  await capture.waitFor(() => Number(document.querySelector('aside [aria-selected="true"]')?.title.match(/retry-(\d+)/)?.[1]) > 95);
  await capture.reducedMotion(true);
  await capture.viewport(440, 720);
  await capture.waitFor(() => document.querySelector('aside')?.inert);
  await capture.click('.jump');
  await capture.evaluate(() => document.querySelector('.file-menu [role="listbox"]').focus());
  await capture.press('Home');
  await capture.press('Enter');
  await capture.waitFor(() => !document.querySelector('.file-menu') && document.querySelector('[data-index="0"] .viewed')?.getAttribute('aria-pressed') === 'true');
  assert.equal(await capture.evaluate(() => document.activeElement === document.querySelector('.jump')), true);
  await capture.waitFor(() => document.querySelector('.viewed-count')?.textContent === '2 of 126 viewed');
  yield { name: 'compact-reviewed-files', inspect: ['.jump', '.viewed-count', first + ' .viewed'] };
}
