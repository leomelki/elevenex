import assert from 'node:assert/strict';

// Use the /connected-workspace component preview. Inspect the same production file
// cards in both layouts, including the two mirrored copies of context in split.
const checks = [
  ['backoff.rs', 'context', 'pub fn delay_ms(attempt: u32) -> u64 {', 'function', 'delay_ms'],
  ['backoff.rs', 'del', '    let delay = 100 * attempt as u64;', 'number', '100'],
  ['backoff.rs', 'add', '    let delay = 250 << attempt.min(5);', 'keyword', 'let'],
  ['backoff.rs', 'add', '    // Cap the exponent before shifting.', 'comment', '// Cap the exponent before shifting.'],
  ['retry.go', 'context', 'func retry(attempt int) bool {', 'keyword', 'func'],
  ['retry.go', 'del', '\tconst limit = 3', 'number', '3'],
  ['retry.go', 'add', '\tconst limit = 5', 'keyword', 'const'],
  ['retry.go', 'add', '\tlog.Printf("attempt %d", attempt)', 'string', '"attempt %d"'],
  ['Dockerfile.ci', 'add', 'FROM golang:1.25', 'keyword', 'FROM'],
  ['Makefile', 'add', '\t$(GO) test -race ./...', 'function', '$(GO)'],
];

export default async function* (capture) {
  const settledPanel = () => capture.waitFor(() => document.getAnimations().every(animation =>
    !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
  await capture.viewport(1520, 940);
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  await capture.evaluate(() => {
    document.querySelector('nav[aria-label="Component preview"]').style.display = 'none';
    document.querySelector('ex-connected-workspace-demo > .controls').style.display = 'none';
  });
  await capture.component('ex-machine-workspace', component => component.store.selectSession({ taskId: '11', sessionId: '101' }));
  const changes = 'ex-workspace-task-header ex-git-bar .stat-slot button';
  await capture.waitFor(selector => document.querySelector(selector), changes);
  await capture.click(changes);
  await capture.waitFor(() => document.querySelector('ex-session-chat-review .lint-note'));
  await settledPanel();
  await capture.click('ex-workspace-panels [aria-label="Expand side panel"]');
  await capture.waitFor(() => document.querySelector('ex-diff-review aside')?.getBoundingClientRect().width > 200);
  await settledPanel();
  await capture.click('ex-session-chat-review button[aria-label^="Comparison:"]');
  await capture.waitFor(() => document.querySelector('[role="menuitemradio"]'));
  await capture.press('Home');
  await capture.press('ArrowDown');
  await capture.press('ArrowDown');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-session-chat-review .summary')?.textContent.includes('126 files'));
  const filter = 'ex-diff-review aside input[type="search"]';
  await capture.fill(filter, 'workers/');
  await capture.waitFor(() => document.querySelectorAll('ex-diff-file:has([data-token])').length === 4 &&
    document.querySelector('.fold')?.title === 'workers/backoff.rs');
  assert.equal(await capture.evaluate(selector => document.activeElement.matches(selector), filter), true);

  for (const layout of ['wide', 'split', 'narrow']) {
    if (layout === 'split') {
      await capture.click('[role="radiogroup"][aria-label="Diff layout"] [role="radio"]:last-of-type');
      await capture.waitFor(() => document.querySelectorAll('ex-split-diff').length === 4);
    }
    if (layout === 'narrow') {
      await capture.reducedMotion(true);
      await capture.click('ex-workspace-panels [aria-label="Return to chat"]');
      await capture.waitFor(() => document.querySelector('ex-diff-review aside')?.inert && !document.querySelector('ex-split-diff'));
      assert.equal(await capture.evaluate(() => Math.round(document.querySelector('ex-workspace-panels').getBoundingClientRect().width)), 440);
    }
    for (const theme of ['light', 'dark']) {
      await capture.theme(theme);
      await capture.settle();
      const colors = await capture.evaluate((checks, split) => {
        if (document.documentElement.scrollWidth > innerWidth) throw new Error('Review overflows the window');
        const colors = {};
        for (const [file, kind, source, token, value] of checks) {
          const card = document.querySelector('ex-session-chat-review [data-file-id="workers/' + file + '"]');
          if (!card) throw new Error('Missing review card for ' + file);
          const rows = [...card.querySelectorAll('[data-kind="' + kind + '"] code')].filter(row => row.textContent === source);
          if (rows.length !== (kind === 'context' && split ? 2 : 1)) throw new Error(file + ' lost ' + kind + ' source: ' + source);
          for (const row of rows) {
            const span = [...row.querySelectorAll('[data-token="' + token + '"]')].find(node => node.textContent === value);
            if (!span || !span.checkVisibility() || getComputedStyle(span).color === getComputedStyle(row).color) {
              throw new Error(file + ' missing visible ' + token + ' color for ' + value);
            }
            if (row.querySelector(':not(span)')) throw new Error('Unexpected markup in source');
            colors[token] = getComputedStyle(span).color;
          }
        }
        return colors;
      }, checks, layout === 'split');
      assert.equal(new Set(Object.values(colors)).size, 5);
      yield { name: theme + '-' + layout, metadata: { colors }, inspect: ['ex-diff-file .fold', 'ex-diff-file code [data-token]'] };
    }
  }
}
