import assert from 'node:assert/strict';

export default async function* (capture) {
  await capture.evaluate(() => { if (location.pathname !== '/connected-workspace') location.href = '/connected-workspace'; });
  const button = (owner, label) => capture.evaluate(({ owner, label }) => {
    const target = Array.from(document.querySelectorAll(owner + ' button')).find(el => el.checkVisibility() &&
      (el.getAttribute('aria-label') === label || el.textContent.trim() === label));
    if (!target) throw new Error('Missing button ' + label);
    target.focus();
  }, { owner, label }).then(() => capture.press('Enter'));
  await capture.viewport(1320, 850);
  await capture.theme('light');
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation .orchestrators')?.checkVisibility());
  await capture.click('ex-workspace-navigation .orchestrators');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-list .row')?.checkVisibility());
  await capture.click('ex-orchestrator-list .row:first-child');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-main ex-question-card')?.checkVisibility());
  yield { name: 'light-decision', inspect: ['ex-orchestrator-list', 'ex-orchestrator-main article'] };
  await button('ex-orchestrator-main article', 'View context');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-main ex-artefact-markdown')?.textContent.includes('Retry handling'));
  yield { name: 'pinned-context', inspect: ['ex-orchestrator-main ex-artefacts'] };
  await button('ex-orchestrator-main', 'Back to decisions');
  await capture.theme('dark');
  await capture.viewport(920, 740);
  await button('ex-orchestrator-list', 'Needs you');
  await capture.waitFor(() => document.querySelectorAll('ex-orchestrator-list .row').length === 1);
  yield { name: 'dark-narrow-inbox', inspect: ['ex-orchestrator-list', 'ex-orchestrator-main article'] };
  await capture.click('ex-question-card label:first-of-type');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-main')?.textContent.includes('No decisions waiting.'));
  await button('ex-orchestrator-main', 'Show answered');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-main article p') && document.querySelector('ex-orchestrator-main article').textContent.includes('Start with 5%'));
  await button('ex-orchestrator-main nav', 'Tasks');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-main .task button')?.checkVisibility());
  await button('ex-orchestrator-main .task', 'Open worker');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-main ex-session-chat')?.checkVisibility());
  await button('ex-orchestrator-main .return', 'Open task');
  await capture.waitFor(() => !document.querySelector('ex-orchestrator-main') && document.querySelector('ex-workspace-task-header')?.checkVisibility());
  await capture.click('ex-workspace-navigation .orchestrators');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-list')?.checkVisibility());
  await capture.reducedMotion(true);
  await button('ex-orchestrator-list', 'New orchestrator');
  await capture.waitFor(() => document.querySelector('#orchestrator-name')?.checkVisibility());
  assert.equal(await capture.evaluate(() => document.querySelector('ex-new-orchestrator [type=submit]').disabled), true);
  yield { name: 'create-orchestrator', inspect: ['ex-new-orchestrator form'] };
  await capture.fill('#orchestrator-name', 'Reconcile refunds');
  await capture.click('ex-new-orchestrator [type=submit]');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-main header h1')?.textContent === 'Reconcile refunds');
  await capture.waitFor(() => document.querySelector('ex-orchestrator-main ex-composer textarea')?.checkVisibility());
  await capture.fill('ex-orchestrator-main ex-composer textarea', 'Coordinate refund reconciliation and report the result here.');
  await capture.press('Enter');
  await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-connected-workspace-demo')).fixture.sentChatActions.some(command => command.action.type === 'send' && command.action.text.includes('refund reconciliation')));
  yield { name: 'new-feature-chat', inspect: ['ex-orchestrator-main header', 'ex-orchestrator-main ex-session-chat'] };
}
