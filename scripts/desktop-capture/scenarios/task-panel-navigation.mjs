import assert from 'node:assert/strict';

/** Exercise panel commands, task visibility and the compact tool header. */
export default async function* (capture) {
  if (await capture.evaluate(() => location.pathname !== '/connected-workspace')) {
    await capture.evaluate(() => { location.href = '/connected-workspace'; });
  }
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  const owner = (fn, input) => capture.component('ex-machine-workspace', fn, input);
  const field = 'input[aria-label="Search tasks and tools"]';
  const title = 'ex-workspace-panels .tool-title';
  const command = async label => {
    await capture.press('k', 2);
    await capture.waitFor(selector => document.activeElement?.matches(selector), field);
    await capture.fill(field, label);
    await capture.waitFor(name => document.querySelector('[aria-selected="true"] .name')?.textContent.trim() === name, label);
    await capture.press('Enter');
    await capture.waitFor(() => !document.querySelector('[aria-label="Close command palette"]'));
  };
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
    await capture.waitFor(() => document.querySelector('.panel-task')?.textContent.trim() === 'Review settlement window');
    await capture.waitFor(() => !document.querySelector('[aria-label="Close command palette"]'));
    assert.equal(await owner(component => component.store.selected()?.sessionId), 101);
    await command('Pin panel to task');
    await owner(component => component.store.selectSession({ taskId: '11', sessionId: '102' }));
    await capture.waitFor(() => document.querySelector('.panel-task')?.textContent.includes('Pinned'));
    assert.equal(await owner(component => component.store.selected()?.sessionId), 102);
    yield { name: theme + '-pinned-task', inspect: ['ex-workspace-task-header', title] };
    await command('Unpin panel and follow chat');
    await capture.waitFor(() => !document.querySelector('.panel-task'));
    await owner(component => component.store.selectSession({ taskId: '12', sessionId: '103' }));
    await capture.waitFor(() => document.querySelector('ex-panel-tool-rail [aria-label="Show side panel"]'));
    await capture.settle();
    yield { name: theme + '-closed-task', inspect: ['ex-workspace-task-header'] };
    await owner(component => component.store.selectSession({ taskId: '11', sessionId: '101' }));
    await capture.waitFor(() => document.querySelector('ex-panel-tool-rail [aria-label="Hide side panel"]'));
    await capture.settle();
    assert.equal(await capture.evaluate(() => !!document.querySelector('ex-panel-target-picker')), false);
    yield { name: theme + '-restored-panel', inspect: [title, 'ex-workspace-panels .panel-layout'] };
    await capture.press('k', 2);
    await capture.waitFor(selector => document.activeElement?.matches(selector), field);
    await capture.press('Escape');
    await capture.waitFor(() => !document.querySelector('[aria-label="Close command palette"]'));
  }
  await capture.viewport(660, 840);
  await capture.waitFor(() => document.activeElement?.closest('ex-workspace-panels'));
  yield { name: 'compact-panel', inspect: [title] };
  await capture.press('Escape');
  await capture.waitFor(() => document.querySelector('ex-panel-tool-rail [aria-label="Show side panel"]'));
}
