import assert from 'node:assert/strict';

/** Codex native agents on the unified board and in their parent's sidebar branch. */
export default async function* (capture) {
  await capture.evaluate(() => { if (location.pathname !== '/connected-workspace') location.href = '/connected-workspace'; });
  await capture.waitFor(() => !!document.querySelector('ex-workspace-navigation ex-task-list'));
  const phase = scene => capture.component('ex-connected-workspace-demo', (c, scene) => c.fixture.delegationScene(scene), scene);
  const finish = () => capture.waitFor(() => document.getAnimations().every(animation =>
    !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
  const board = 'ex-agent-work-board';
  const card = title => capture.evaluate(title => [...document.querySelectorAll('ex-agent-work-board .agent')]
    .findIndex(row => row.querySelector('.agent-title')?.textContent.trim() === title), title);
  const inspect = index => `${board} .agent:nth-child(${index + 1}) .primary-action`;
  const transcript = '.agent-conversation';
  const row = title => capture.evaluate(title => {
    const row = [...document.querySelectorAll('ex-workspace-navigation [data-native-agent]')]
      .find(row => row.querySelector('.title')?.textContent.trim() === title);
    return row && '[data-session-id="' + row.getAttribute('data-session-id') + '"] > .select';
  }, title);
  const back = transcript + ' .agent-breadcrumb button';

  await capture.viewport(1360, 920);
  await capture.reducedMotion(false);
  await capture.theme('light');
  await phase('native');
  await capture.component('ex-machine-workspace', c => c.store.selectSession({ taskId: '11', sessionId: '101' }));
  await capture.waitFor(() => document.querySelectorAll('ex-agent-work-board .agent').length === 3);
  assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll('ex-agent-work-board .agent')].map(row =>
    [row.querySelector('.agent-title').textContent.trim(), row.dataset.state, row.querySelector('.source')?.textContent.trim()])), [
    ['Map checkout sessions', 'running', 'In this turn'],
    ['Scan CI logs', 'error', 'In this turn'],
    ['Check flaky history', 'stopped', 'In this turn'],
  ]);
  assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll('ex-agent-work-board .stop')].filter(button => button.checkVisibility())
    .map(button => button.getAttribute('aria-label'))), ['Stop Map checkout sessions']);
  // The message stays in the thread; the close is the card's Stopped status.
  await capture.waitFor(() => document.querySelector('[data-work-step="send-map"]')?.textContent.includes('Messaged Map checkout sessions'));
  assert.equal(await capture.evaluate(() => !!document.querySelector('[data-work-step="close-history"]')), false);
  await capture.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'center' }), board);
  await finish();
  yield { name: 'light-native-board', inspect: [board, '[data-work-step="send-map"]'] };

  const failed = await card('Scan CI logs');
  await capture.evaluate(selector => document.querySelector(selector).focus(), inspect(failed));
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('.agent-conversation .banner.danger')?.checkVisibility());
  await capture.waitFor(() => document.querySelector('.agent-conversation')?.textContent.includes('Partial history.'));
  assert.match(await capture.evaluate(() => document.querySelector('.agent-conversation .lineage').textContent), /Codex subagent/);
  assert.equal(await capture.evaluate(() => !!document.querySelector('.agent-dialog')), false);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector)?.getAttribute('aria-current'), await row('Scan CI logs')), 'true');
  assert.equal(await capture.evaluate(selector => document.querySelector(selector)?.draggable, await row('Scan CI logs')), false);
  assert.equal(await capture.evaluate(() => document.querySelector('.parent-conversation').inert), true);
  await finish();
  yield { name: 'light-failed-partial', inspect: [transcript, '.agent-conversation .banner.danger', await row('Scan CI logs')] };

  await capture.theme('dark');
  await capture.click(await row('Check flaky history'));
  await capture.waitFor(() => document.querySelector('.agent-conversation h2')?.textContent.includes('Check flaky history'));
  await capture.waitFor(() => document.querySelector('.agent-conversation .empty h3')?.textContent.includes('No other activity'));
  assert.equal(await capture.evaluate(() => !!document.querySelector('.agent-conversation .pinned-result')), true);
  await finish();
  yield { name: 'dark-result-only', inspect: [transcript, '.agent-conversation .pinned-result', await row('Check flaky history')] };

  await capture.click(await row('Map checkout sessions'));
  await capture.waitFor(() => document.querySelector('.agent-conversation h2')?.textContent.includes('Map checkout sessions'));
  await capture.waitFor(() => document.querySelector('.agent-conversation ex-tool-step')?.checkVisibility());
  await finish();
  yield { name: 'dark-running-agent', inspect: [transcript, '.agent-conversation .transcript', await row('Map checkout sessions')] };

  await capture.click(back);
  await capture.waitFor(() => !document.querySelector('.agent-conversation'));
  assert.equal(await capture.evaluate(() => document.activeElement === document.querySelector('[data-session-id="101"] > .select')), true);

  await capture.viewport(760, 860);
  await capture.reducedMotion(true);
  await capture.theme('light');
  await capture.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'center' }), board);
  await finish();
  assert.equal(await capture.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  yield { name: 'light-narrow-reduced-motion', inspect: [board] };
  await capture.click(inspect(await card('Map checkout sessions')));
  await capture.waitFor(() => document.querySelector('.agent-conversation .agent-breadcrumb')?.checkVisibility());
  await finish();
  yield { name: 'light-narrow-agent-conversation', inspect: [transcript, '.agent-conversation .agent-breadcrumb'] };
  await capture.click(back);
  await capture.waitFor(() => !document.querySelector('.agent-conversation'));

  await capture.click('ex-agent-work-board .stop[aria-label="Stop Map checkout sessions"]');
  await capture.waitFor(() => document.querySelector('ex-agent-work-board .agent')?.dataset.state === 'stopped');
  await phase('native-done');
  await capture.waitFor(() => document.querySelector('.agent-outcomes .agent-chip')?.checkVisibility());
  assert.equal(await capture.evaluate(() => document.querySelectorAll('.agent-outcomes .agent-chip').length), 3);
  await capture.evaluate(() => document.querySelector('.agent-outcomes')?.scrollIntoView({ block: 'center' }));
  await finish();
  yield { name: 'light-narrow-folded-identity', inspect: ['.agent-outcomes', 'ex-turn footer'] };

}
