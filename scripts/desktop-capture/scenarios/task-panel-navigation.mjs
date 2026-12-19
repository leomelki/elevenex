import assert from 'node:assert/strict';

/** Exercise the normal task picker and a pinned panel without changing the open chat. */
export default async function* (capture) {
  if (await capture.evaluate(() => location.pathname !== '/connected-workspace')) {
    await capture.evaluate(() => { location.href = '/connected-workspace'; });
  }
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  const owner = (fn, input) => capture.component('ex-machine-workspace', fn, input);
  const field = 'input[aria-label="Search tasks and tools"]';
  const pin = 'ex-panel-target-picker .pin';
  const waitTask = name => capture.waitFor(label =>
    document.querySelector('ex-panel-target-picker .target-name')?.textContent.trim() === label, name);
  await capture.viewport(1440, 960);
  await owner(component => component.store.selectProject('all'));

  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.reducedMotion(theme === 'dark');
    await owner(component => component.store.selectSession({ taskId: '11', sessionId: '101' }));
    await capture.waitFor(() => document.querySelector('ex-chat ex-composer textarea'));
    await capture.settle();
    await capture.click('ex-workspace-navigation .tool-search');
    await capture.waitFor(selector => document.activeElement?.matches(selector), field);
    await capture.fill(field, 'settlement diff');
    await capture.waitFor(() => document.querySelector('[aria-label="Destinations"] [aria-selected="true"] .name')?.textContent.trim() === 'Changes');
    yield { name: theme + '-task-search', inspect: [field, '[aria-label="Destinations"]'] };
    await capture.press('Enter');
    await waitTask('Review settlement window');
    await capture.waitFor(() => !document.querySelector('[aria-label="Close command palette"]'));
    assert.equal(await owner(component => component.store.selected()?.sessionId), 101);
    await capture.click(pin);
    await owner(component => component.store.selectSession({ taskId: '11', sessionId: '102' }));
    await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'true', pin);
    await waitTask('Review settlement window');
    assert.equal(await owner(component => component.store.selected()?.sessionId), 102);
    yield { name: theme + '-pinned-task', inspect: ['ex-workspace-task-header', 'ex-panel-target-picker', pin] };
    await capture.click(pin);
    await waitTask('Make retries safe');
    await capture.press('k', 2);
    await capture.waitFor(selector => document.activeElement?.matches(selector), field);
    await capture.press('Escape');
    await capture.waitFor(() => !document.querySelector('[aria-label="Close command palette"]'));
  }
}
