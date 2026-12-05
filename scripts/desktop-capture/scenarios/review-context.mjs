import assert from 'node:assert/strict';

export default async function* (capture) {
  const file = 'ex-session-chat-review [data-file-id="src/payments/retry.ts"]';
  const firstGap = file + ' [data-gap-row="0"]';
  const reveal = firstGap + ' .context-action';
  const hide = firstGap + ' .hide-context';
  const line = file + ' [data-line-id="context:1"]';
  await capture.viewport(1440, 900);
  await capture.theme('dark');
  await capture.reducedMotion(true);
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  await capture.evaluate(() => {
    document.querySelector('nav[aria-label="Component preview"]').style.display = 'none';
    document.querySelector('ex-connected-workspace-demo > .controls').style.display = 'none';
  });
  await capture.component('ex-machine-workspace', component => component.store.selectSession({ taskId: '11', sessionId: '101' }));
  await capture.waitFor(() => document.querySelector('ex-workspace-task-header ex-git-bar .stat-slot button'));
  await capture.click('ex-workspace-task-header ex-git-bar .stat-slot button');
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-disabled') === 'false', reveal);
  assert.equal(await capture.evaluate(() =>
    Math.round(document.querySelector('ex-workspace-panels').getBoundingClientRect().width)), 440);
  assert.equal(await capture.evaluate(selector => !!document.querySelector(selector), line), false);
  const toolbar = 'ex-session-chat-review .actions';
  assert.deepEqual(await capture.evaluate(selector => [...document.querySelectorAll(selector + ' button')]
    .map(button => button.getAttribute('aria-label')), toolbar), ['Wrap lines', 'Refresh changes']);
  await capture.waitFor(() => document.querySelector('ex-session-chat-review .lint-note'));
  yield { name: 'compact-show-more', inspect: ['ex-workspace-panels', toolbar, firstGap, reveal] };

  await capture.evaluate(selector => document.querySelector(selector).focus(), reveal);
  await capture.press('Enter');
  await capture.waitFor(selector => document.querySelector(selector)?.textContent.includes('import'), line);
  await capture.waitFor(selector => document.activeElement?.matches(selector), hide);
  await capture.waitFor(selector => {
    const target = document.querySelector(selector)?.getBoundingClientRect();
    const area = document.querySelector('ex-diff-review .scroller').getBoundingClientRect();
    return !!target && target.top >= area.top + 24 && target.bottom <= area.bottom;
  }, line);
  yield { name: 'compact-expanded-context', inspect: ['ex-workspace-panels', firstGap, line, ':focus'] };
  await capture.press('Enter');
  await capture.waitFor(selector => !document.querySelector(selector), line);
  await capture.waitFor(selector => document.activeElement?.matches(selector), reveal);

  await capture.evaluate(() => { location.href = '/review-window'; });
  await capture.viewport(1120, 800);
  await capture.theme('light');
  await capture.waitFor(() => document.querySelector('[role="radiogroup"][aria-label="Diff layout"] [role="radio"]:last-of-type'));
  await capture.evaluate(() => { document.querySelector('nav[aria-label="Component preview"]').style.display = 'none'; });
  await capture.click('[role="radiogroup"][aria-label="Diff layout"] [role="radio"]:last-of-type');
  await capture.click(reveal);
  await capture.waitFor(selector => {
    const row = document.querySelector(selector)?.closest('ex-split-diff');
    return !!row && row.getBoundingClientRect().top >= document.querySelector('ex-diff-review .scroller').getBoundingClientRect().top + 24;
  }, line);
  yield { name: 'split-expanded-context', inspect: ['ex-split-diff', firstGap, line] };
}
