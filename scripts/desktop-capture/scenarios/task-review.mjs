import assert from 'node:assert/strict';

// Run against the /review-window component preview with the normal sandboxed Electron shell.
export default async function* (capture) {
  const panel = 'ex-session-chat-review';
  const filter = panel + ' input[type="search"]';
  const source = panel + ' button[aria-label^="Comparison:"]';
  await capture.viewport(1120, 800);
  await capture.waitFor(() => document.querySelector('ex-review-window .lint-note'));
  // Match a dedicated window without the component gallery's own navigation.
  await capture.evaluate(() => { document.querySelector('nav[aria-label="Component preview"]').style.display = 'none'; });
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.settle();
    assert.equal(await capture.evaluate(() => document.querySelector('aside').checkVisibility()), true);
    yield { name: theme + '-branch-review', inspect: [panel + ' h2', '.comparison-bar', 'ex-diff-review aside', '.lint-note'] };
  }
  await capture.click('[aria-label="Diff layout"] button:last-child');
  await capture.waitFor(() => document.querySelector('ex-split-diff .lint-note'));
  assert.ok(await capture.evaluate(() => [...document.querySelectorAll('ex-split-diff .cell[data-kind="del"] code')].some(line => line.textContent.includes('gateway.charge'))));
  yield { name: 'side-by-side', inspect: ['ex-split-diff', '.lint-note'] };
  await capture.click('.lint-toggle');
  await capture.waitFor(() => !document.querySelector('.lint-note'));
  await capture.click('.lint-toggle');
  await capture.fill(filter, 'receipts');
  await capture.waitFor(() => document.querySelectorAll('ex-diff-file').length === 1 && document.querySelector('.fold')?.title === 'src/payments/receipts.ts');
  await capture.fill(filter, 'no-such-file');
  await capture.waitFor(() => document.querySelector('.feedback h3')?.textContent === 'No matching files');
  await capture.click('.feedback button');
  await capture.waitFor(() => document.querySelectorAll('ex-diff-file').length === 4);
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
  yield { name: 'turn-review', inspect: ['.overview', '.line'] };
  await capture.click(source);
  await capture.waitFor(() => document.querySelector('[role="menuitemradio"]'));
  await capture.press('Home');
  await capture.press('Enter');
  await capture.click('ex-project-lint > button');
  await capture.waitFor(() => document.querySelector('.lint-panel .launch button[exButton]'));
  await capture.click('.lint-panel .launch button[exButton]');
  await capture.waitFor(() => document.querySelector('.lint-panel pre')?.textContent.includes('no-trailing-spaces'));
  await capture.evaluate(async () => {
    const modal = document.querySelector('.lint-panel').closest('.ex-modal-layer');
    await Promise.all(modal.getAnimations({ subtree: true }).filter(animation =>
      Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => undefined)));
  });
  await capture.settle();
  yield { name: 'project-lint', inspect: ['.lint-panel', '.lint-panel pre'] };
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('.lint-panel'));
  assert.equal(await capture.evaluate(() => document.activeElement?.textContent.trim()), 'Project lint');
  await capture.click(source);
  await capture.waitFor(() => document.querySelector('[role="menuitemradio"]'));
  await capture.press('Home');
  await capture.press('ArrowDown');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('.fold')?.title === 'docs/payments.md');
  await capture.reducedMotion(true);
  await capture.viewport(420, 680);
  await capture.settle();
  assert.equal(await capture.evaluate(() => document.querySelector('aside').checkVisibility()), false);
  assert.equal(await capture.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  yield { name: 'compact-last-commit', inspect: ['.overview', '.review-tools', '.line'] };
}
