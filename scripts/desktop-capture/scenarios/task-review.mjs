import assert from 'node:assert/strict';

// Run against the /review-window component preview with the normal sandboxed Electron shell.
export default async function* (capture) {
  const panel = 'ex-session-chat-review';
  const filter = panel + ' aside input[type="search"]';
  const source = panel + ' button[aria-label^="Comparison:"]';
  await capture.viewport(1120, 800);
  await capture.waitFor(() => document.querySelector('ex-review-window .lint-note'));
  // Match a dedicated window without the component gallery's own navigation.
  await capture.evaluate(() => { document.querySelector('nav[aria-label="Component preview"]').style.display = 'none'; });
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.settle();
    assert.equal(await capture.evaluate(() => document.querySelector('aside').checkVisibility()), true);
    yield { name: theme + '-branch-review', inspect: [panel + ' .bar', 'ex-diff-review aside', '.lint-note'] };
  }
  await capture.fill(filter, 'retry-button');
  await capture.waitFor(() => {
    const tokens = [...document.querySelectorAll('ex-diff-file code [data-token]')];
    return document.querySelectorAll('ex-diff-file').length === 2
      && tokens.some(token => token.textContent === '[disabled]')
      && tokens.some(token => token.textContent === '16px');
  });
  for (const theme of ['dark', 'light']) {
    await capture.theme(theme);
    await capture.settle();
    assert.deepEqual(await capture.evaluate(() => {
      const tokens = [...document.querySelectorAll('ex-diff-file code [data-token]')];
      return ['<button', '[disabled]', '"pending"', 'padding', '16px'].map(text => {
        const token = tokens.find(node => node.textContent === text);
        return token && getComputedStyle(token).color !== getComputedStyle(token.closest('code')).color;
      });
    }), [true, true, true, true, true]);
    assert.equal(await capture.evaluate(() => document.querySelector('ex-diff-file code button')), null);
    yield { name: theme + '-html-and-css', inspect: ['ex-diff-file code [data-token]'] };
  }
  await capture.fill(filter, '');
  await capture.waitFor(() => document.querySelector('.lint-note'));
  await capture.click('[role="radiogroup"][aria-label="Diff layout"] [role="radio"]:last-of-type');
  await capture.waitFor(() => document.querySelector('ex-split-diff .lint-note'));
  assert.ok(await capture.evaluate(() => [...document.querySelectorAll('ex-split-diff .cell[data-kind="del"] code')].some(line => line.textContent.includes('gateway.charge'))));
  yield { name: 'side-by-side', inspect: ['ex-split-diff', '.lint-note'] };
  await capture.fill(filter, 'retry-button');
  await capture.waitFor(() => {
    const tokens = [...document.querySelectorAll('ex-split-diff .cell[data-kind="add"] code [data-token]')];
    return document.querySelectorAll('ex-diff-file').length === 2
      && tokens.some(token => token.textContent === '[disabled]')
      && tokens.some(token => token.textContent === '16px');
  });
  await capture.settle();
  yield { name: 'side-by-side-html-and-css', inspect: ['ex-split-diff code [data-token]'] };
  await capture.fill(filter, 'receipts');
  await capture.waitFor(() => document.querySelectorAll('ex-diff-file').length === 1 && document.querySelector('.fold')?.title === 'src/payments/receipts.ts');
  await capture.fill(filter, 'no-such-file');
  await capture.waitFor(() => document.querySelector('ex-diff-review .empty p')?.textContent.includes('no-such-file'));
  // The sidebar field keeps focus and clears itself; no separate Clear button is shown beside it.
  assert.equal(await capture.evaluate(() => document.querySelector('ex-diff-review .empty button')), null);
  await capture.fill(filter, '');
  await capture.waitFor(() => document.querySelectorAll('ex-diff-file').length === 6);
  assert.equal(await capture.evaluate(() => document.activeElement?.type), 'search');
  await capture.click(source);
  await capture.waitFor(() => document.querySelector('[role="menuitemradio"]'));
  yield { name: 'choose-comparison', inspect: ['[role="menu"]'] };
  await capture.press('Home');
  await capture.press('ArrowDown');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('.fold')?.title === 'docs/payments.md');
  await capture.click(source);
  await capture.waitFor(() => document.querySelector('[role="menuitemradio"]'));
  await capture.press('End');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('.fold')?.title === 'skill-test.txt');
  yield { name: 'turn-review', inspect: ['.bar', '.line'] };
  await capture.click(source);
  await capture.waitFor(() => document.querySelector('[role="menuitemradio"]'));
  await capture.press('Home');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('.lint-note'));
  assert.equal(await capture.evaluate(() => document.querySelector('button[aria-label="Run project lint"]')), null);
  await capture.click(source);
  await capture.waitFor(() => document.querySelector('[role="menuitemradio"]'));
  await capture.press('Home');
  await capture.press('ArrowDown');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('.fold')?.title === 'docs/payments.md');
  await capture.reducedMotion(true);
  await capture.viewport(420, 680);
  await capture.waitFor(() => {
    const navigator = document.querySelector('ex-diff-review aside');
    return navigator.inert && navigator.getBoundingClientRect().width === 0;
  });
  assert.equal(await capture.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  yield { name: 'compact-last-commit', inspect: ['.bar', 'ex-diff-review .toolbar', '.line'] };
}
