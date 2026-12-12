import assert from 'node:assert/strict';

/** Isolated preview bridge only. Exercise native focus and task routing without dispatching a decision. */
export default async function* (capture) {
  const workspace = 'ex-leads-workspace-demo > .window';
  const lead = 'ex-lead-outline [data-focus-key="lead:7"]';
  const controls = 'ex-lead-shortcuts';
  const replyMenu = controls + ' [aria-label="Jump to a reply"]';
  const tool = id => 'ex-panel-tool-rail [data-panel-tool="' + id + '"][aria-pressed=true]';
  const shown = selector => capture.waitFor(css => document.querySelector(css)?.getClientRects().length, selector);
  const focus = selector => capture.waitFor(css => document.activeElement?.matches(css), selector);
  const sessionIs = async (task, session) => {
    const target = await capture.component('ex-machine-workspace', page => page.store.selected());
    assert.equal(target?.taskId, task);
    assert.equal(target?.sessionId, session);
  };
  const go = async selector => {
    await shown(selector);
    await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center' }), selector);
    await capture.settle();
    await capture.click(selector);
  };
  const still = async () => {
    await capture.waitFor(() => document.getAnimations().every(animation =>
      !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
    await capture.settle();
  };
  await capture.viewport(1512, 930);
  await capture.theme('dark');
  await capture.reducedMotion(true);
  await capture.evaluate(() => { location.href = '/leads-workspace?leads=on&tools=1'; });
  await go(lead);
  await shown('ex-lead-tool-handoff');
  await shown('.decision-toggle');
  await still();
  yield { name: 'lead-conversation', selector: workspace, inspect: [controls, '.decision-toggle', 'ex-lead-wake'] };

  await go(replyMenu);
  const menu = 'ex-dropdown-menu[aria-label="Replies in this conversation"]';
  await shown(menu);
  assert.equal(await capture.evaluate(() => document.querySelector('ex-dropdown-menu .asset')?.textContent.trim()), 'Retry validation');
  await still();
  yield { name: 'lead-replies', selector: workspace, inspect: [menu, replyMenu] };
  await capture.press('End');
  await capture.press('Enter');
  await focus('ex-turn .timeline-row.reply');
  assert.equal(await capture.evaluate(() => document.activeElement.textContent.includes('I split the work')), true);
  await go(controls + ' [aria-label="Switch lead or agent"]');
  await shown('ex-dropdown-menu .item');
  await capture.press('Escape');
  await focus(controls + ' [aria-label="Switch lead or agent"]');
  await go(replyMenu);
  await shown(menu);
  await capture.press('Home');
  await capture.press('Enter');
  await focus('ex-turn .timeline-row.reply');
  await go('ex-lead-view button.artefact-card');
  await capture.waitFor(() => document.querySelector('ex-artefacts')?.textContent.includes('200 concurrent retries'));
  assert.equal(await capture.evaluate(css => document.querySelector(css).getAttribute('aria-current'), lead), 'true');
  await still();
  yield { name: 'linked-result', selector: workspace, inspect: ['ex-lead-view button.artefact-card', 'ex-artefacts'] };

  for (const [label, id] of [['Previews', 'browser'], ['Artefacts', 'artefacts'], ['Code', 'code']]) {
    await go(controls + ' [aria-label="' + label + ' across tasks"]');
    await shown(tool(id));
    assert.equal(await capture.evaluate(css => document.querySelector(css).getAttribute('aria-current'), lead), 'true');
    if (id === 'artefacts') {
      await capture.waitFor(() => document.querySelector('ex-lead-tools')?.textContent.includes('Retry validation'));
      await still();
      yield { name: 'lead-artefacts', selector: workspace, inspect: [controls, 'ex-lead-tools'] };
    }
  }

  await go('ex-panel-tool-rail [data-panel-tool="tasks"]');
  const stop = '#workspace-panel-tasks [data-entry-key="e2e"] [data-task-action="stop"] button';
  await go(stop);
  await focus('[data-cancel-task]');
  await still();
  yield { name: 'stop-confirmation', selector: workspace, inspect: [stop, '.confirm'] };
  await capture.press('Escape');
  await focus(stop);

  await go('ex-needs-you-list [data-needs-you-key="decision:32"] button.select');
  const approval = 'ex-decision-card [data-answer="approve"]';
  await shown('#workspace-panel-changes ex-review-approval');
  await go(approval);
  await focus('ex-approval-action [data-cancel-approval]');
  await still();
  yield { name: 'approval-scope', selector: workspace, inspect: ['ex-decision-card', 'ex-review-approval'] };
  await capture.press('Escape');
  await focus(approval);
  assert.equal(await capture.component('ex-leads-workspace-demo', demo => demo.fixture.sentAnswers.length), 0);

  await capture.theme('light');
  await go(lead);
  await shown(replyMenu);
  await capture.viewport(960, 760);
  await still();
  if (await capture.evaluate(() => !!document.querySelector('ex-app-shell main[inert]')))
    await capture.click('ex-panel-tool-rail [aria-pressed="true"]');
  await capture.waitFor(() => !document.querySelector('ex-app-shell main[inert]'));
  await still();
  yield { name: 'compact-light', selector: workspace, inspect: [controls, '.decision-toggle'] };
  await go('.decision-toggle');
  await shown('ex-lead-view ex-decision-card input[type=radio]');
  await capture.evaluate(() => document.querySelector('ex-lead-view ex-decision-card input[type=radio]').focus());
  await capture.press('Escape');
  await focus('.decision-toggle');
  await go('ex-lead-wake button.agent');
  await shown('ex-lead-owner-line button.back');
  await sessionIs(22, 221);
  await go('ex-lead-owner-line button.back');
  await shown(replyMenu);

  // The same lead title in two different projects. Start in the filtered
  // sidebar, switch by keyboard and return with the pointer.
  await capture.viewport(1512, 930);
  await capture.evaluate(() => { location.href = '/leads-workspace?leads=on&tools=1&switch=1'; });
  const switcher = controls + ' [aria-label="Switch lead or agent"]';
  const store = '[data-switch-lead="87"]';
  await go('ex-project-rail button[aria-label^="Payments"]');
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation header h1')?.textContent.trim() === 'Payments');
  await go(lead);
  await shown(switcher);
  await capture.evaluate(css => document.querySelector(css).focus(), switcher);
  await capture.press('Enter');
  await shown(store);
  assert.equal(await capture.evaluate(css => document.querySelector(css).textContent.includes('Storefront'), store), true);
  await capture.press('Home');
  await capture.press('ArrowDown');
  await focus(store);
  await still();
  yield { name: 'switch-project', selector: workspace, inspect: [store, switcher] };
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation header h1')?.textContent.trim() === 'Storefront' &&
    document.querySelector('ex-lead-view')?.textContent.includes('The checkout keyboard review is underway.'));
  await go(switcher);
  await shown('[data-switch-task="13"]');
  await capture.press('End');
  await focus('[data-switch-task="13"]');
  await capture.press('Enter');
  await shown('ex-lead-owner-line button.back');
  await sessionIs(13, 104);
  await capture.evaluate(() => document.querySelector('ex-lead-owner-line button.back').focus());
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-lead-view')?.textContent.includes('The checkout keyboard review is underway.'));
  await go(switcher);
  await go('[data-switch-lead="7"]');
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation header h1')?.textContent.trim() === 'Payments' &&
    document.querySelector('ex-lead-view button.artefact-card')?.textContent.includes('Retry validation'));
  assert.equal(await capture.component('ex-leads-workspace-demo', demo => demo.fixture.sentAnswers.length), 0);

  await capture.evaluate(() => { location.href = '/leads-workspace?leads=on&tools=1&long=1'; });
  await go(lead);
  const long = 'ex-turn[data-chat-anchor="long:reply"]';
  const picture = long + ' .media-output img';
  await shown(picture);
  await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center' }), picture);
  await capture.waitFor(css => document.querySelector(css)?.naturalWidth > 0, picture);
  await shown(long + ' ex-agent-work-reply');
  await capture.waitFor(css => document.querySelector(css)?.textContent.includes('The reviewer confirmed'), long);
  assert.equal(await capture.evaluate(css => document.querySelector(css).textContent.includes('Private tool payload'), long), false);
  assert.equal(await capture.evaluate(css => document.querySelector(css + ' .timeline-row.reply button .link-label').textContent.trim(), long), 'check details');
  await still();
  yield { name: 'delivered-media', selector: workspace, inspect: [picture, long + ' ex-agent-work-reply'] };
  await go(long + ' button.work');
  await still();
  await capture.waitFor(css => document.querySelector(css).getBoundingClientRect().height >
    document.querySelector('ex-chat-scroll .viewport').clientHeight * 2, long);
  await go(replyMenu);
  await shown(menu);
  await capture.press('End');
  await capture.press('Enter');
  await focus(long + ' .timeline-row.reply');
  await still();
  await capture.waitFor(() => {
    const bounds = document.querySelector('ex-chat-scroll .viewport').getBoundingClientRect();
    const reply = document.activeElement.getBoundingClientRect();
    const sticky = document.querySelector('ex-chat-scroll .reminder')?.getBoundingClientRect();
    return reply.top >= (sticky?.bottom ?? bounds.top) && reply.top < bounds.bottom - 50;
  });
  assert.equal(await capture.evaluate(() => document.activeElement.textContent.includes('retry checks passed')), true);
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-view button.artefact-card').length), 1);
  yield { name: 'jump-after-long-turn', selector: workspace, inspect: [long + ' .timeline-row.reply', replyMenu] };
}
