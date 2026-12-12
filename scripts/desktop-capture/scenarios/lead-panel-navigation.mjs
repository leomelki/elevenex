import assert from 'node:assert/strict';

/** Production panel owners over the isolated /leads-workspace bridge. No approvals are submitted. */
export default async function* (capture) {
  const rail = 'ex-panel-tool-rail';
  const panel = 'ex-app-shell aside.panel';
  const picker = 'ex-panel-target-picker button.target';
  const workspace = 'ex-leads-workspace-demo > .window';
  const pin = 'ex-panel-target-picker button.pin';
  const lead = 'ex-lead-outline [data-focus-key="lead:7"]';
  const field = '[role="dialog"] input[role="combobox"]';
  const tool = id => `${rail} [data-panel-tool="${id}"]`;
  const target = id => `ex-panel-target-strip [data-panel-target="${id}"]`;
  const finish = async () => {
    await capture.waitFor(() => document.getAnimations().every(animation =>
      !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
    await capture.settle();
  };
  const selected = (button, attribute = 'aria-pressed') =>
    capture.evaluate((selector, attr) => document.querySelector(selector)?.getAttribute(attr) === 'true', button, attribute);
  const waitTool = id => capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'true', tool(id));
  const openTool = async id => {
    if (!await selected(tool(id))) await capture.click(tool(id));
    await waitTool(id);
  };
  const waitTask = name => capture.waitFor((selector, label) => document.querySelector(selector)?.getAttribute('aria-label') === 'Task shown: ' + label, picker, name);
  const parkPointer = () => capture.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });

  await capture.viewport(1512, 930);
  await capture.theme('dark');
  await capture.evaluate(() => { location.href = '/leads-workspace?leads=on&tools=1'; });
  await capture.waitFor(selector => document.querySelector(selector), lead);
  await capture.click(lead);
  await capture.waitFor(() => document.querySelector('ex-lead-view ex-lead-header'));
  await openTool('tasks');
  const reviewTask = '#workspace-panel-tasks [data-entry-key="retries"] .review-action';
  const taskDiff = '#workspace-panel-tasks [data-entry-key="retries"] button.diff';
  await capture.waitFor(selector => document.querySelector(selector), reviewTask);
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-label')?.includes('3 additions, 3 deletions'), taskDiff);
  await parkPointer();
  await finish();
  yield { name: 'dark-tools-in-lead', selector: workspace, inspect: [lead, 'ex-lead-header', rail, reviewTask] };

  const mention = 'ex-lead-view button.task-mention[aria-label="Inspect Remove legacy coupon flow"]';
  await capture.waitFor(selector => document.querySelector(selector), mention);
  await capture.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), mention);
  await capture.click(mention);
  await capture.waitFor(() => document.querySelector('ex-task-peek .change-summary'));
  await finish();
  yield { name: 'dark-task-mention-in-chat', selector: workspace, inspect: [mention, 'ex-task-peek', 'ex-lead-tool-handoff'] };
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('ex-task-peek'));
  const handoff = 'ex-lead-tool-handoff button';
  await capture.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), handoff);
  await capture.click(handoff);
  await waitTool('browser'); await waitTask('Idempotent payment retries');
  assert.equal(await selected(lead, 'aria-current'), true, 'An explicit lead handoff opens in place');
  await openTool('tasks');

  await capture.hover('#workspace-panel-tasks [data-entry-key="retries"] button.open');
  await capture.waitFor(() => document.querySelector('ex-task-peek .change-summary'));
  await finish();
  yield { name: 'dark-peek-before-opening', selector: workspace, inspect: ['ex-task-peek', reviewTask] };
  await parkPointer();
  await capture.waitFor(() => !document.querySelector('ex-task-peek'));

  await capture.click(taskDiff);
  await waitTool('changes');
  await waitTask('Idempotent payment retries');
  assert.equal(await selected(lead, 'aria-current'), true, 'Inspecting a task retains the lead chat');
  await capture.waitFor(() => document.querySelector('#workspace-panel-changes ex-diff-review'));
  await finish();
  yield { name: 'dark-changes-beside-lead', selector: workspace, inspect: [lead, rail, picker, target(21), '#workspace-panel-changes'] };

  const panelHead = 'ex-workspace-panels .panel-head';
  await capture.click(panelHead + ' [aria-label="Expand side panel"]');
  const showPlan = panelHead + ' [aria-label="Show task plan alongside tool"]';
  await capture.waitFor(selector => document.querySelector(selector), showPlan);
  await finish();
  await capture.click(showPlan);
  const split = 'ex-workspace-panels aside[aria-label="Task plan"]';
  const inspectTask = split + ' [data-entry-key="e2e"] button.open';
  await capture.waitFor(selector => document.querySelector(selector), split + ' [data-entry-key="e2e"] button.diff');
  await finish();
  await capture.click(inspectTask + ' strong');
  await waitTask('E2E checkout tests');
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-current') === 'true', inspectTask);
  assert.equal(await selected(lead, 'aria-current'), true, 'Inspecting a split-plan card preserves the lead conversation');
  await parkPointer();
  await finish();
  yield { name: 'dark-expanded-plan-and-changes', selector: workspace, inspect: [split, inspectTask, picker, '#workspace-panel-changes'] };
  await capture.click(showPlan);
  await capture.click(panelHead + ' [aria-label="Return to chat"]');
  await finish();

  await capture.click(picker);
  const follow = 'ex-dropdown-menu[aria-label="Task shown in the side panel"] [role="menuitem"]';
  await capture.waitFor(selector => document.querySelector(selector)?.textContent.includes('Follow lead updates'), follow);
  await finish();
  yield { name: 'dark-panel-task-picker', selector: workspace, inspect: [picker, follow, 'ex-dropdown-menu [role="menuitemradio"][aria-checked="true"]'] };
  await capture.click(follow);
  const stopFollowing = 'ex-panel-target-picker [aria-label="Stop following lead updates"]';
  await capture.waitFor(selector => document.querySelector(selector), stopFollowing);
  await capture.click(stopFollowing);
  await capture.waitFor(selector => !document.querySelector(selector), stopFollowing);

  await capture.click(rail + ' [aria-label="Find a task or tool"]');
  await capture.waitFor(selector => document.activeElement?.matches(selector), field);
  await capture.fill(field, 'coupon brow');
  await capture.waitFor(() => document.querySelectorAll('[role="dialog"] [role="option"]').length === 1);
  await finish();
  yield { name: 'dark-search-task-and-tool', selector: workspace, inspect: [field, '[role="dialog"] [role="option"][aria-selected="true"]'] };
  await capture.press('Enter');
  await waitTool('browser');
  await waitTask('Remove legacy coupon flow');
  assert.equal(await selected(lead, 'aria-current'), true, 'A palette destination opens beside the current conversation');
  await finish();

  if (!await selected(pin)) await capture.click(pin);
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'true', pin);
  const leadFold = 'ex-lead-outline [data-lead-id="7"] .lead-row .fold';
  if (!await selected(leadFold, 'aria-expanded')) await capture.click(leadFold);
  const taskFold = 'ex-lead-outline [data-task-id="21"] header .toggle';
  await capture.waitFor(selector => document.querySelector(selector), taskFold);
  if (!await selected(taskFold, 'aria-expanded')) await capture.click(taskFold);
  await finish();
  const session = 'ex-lead-outline [data-session-id="211"] > button.select';
  await capture.click(session);
  await capture.waitFor(() => document.querySelector('ex-workspace-task-header') && !document.querySelector('ex-lead-view'));
  await waitTool('browser');
  await waitTask('Remove legacy coupon flow');
  await finish();
  yield { name: 'dark-pinned-across-chats', selector: workspace, inspect: [session, pin, picker, '#workspace-panel-browser'] };
  await capture.click(pin);
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-pressed') !== 'true', pin);
  await capture.click(lead);
  await finish();

  await openTool('changes');
  await capture.click(target('all'));
  await waitTask('All tasks');
  const start = 'ex-lead-tools .review-invite button';
  await capture.waitFor(selector => document.querySelector(selector)?.parentElement?.textContent.includes('2 ready for review'), start);
  await finish();
  yield { name: 'dark-all-task-changes', selector: workspace, inspect: [rail, picker, 'ex-lead-tools .overview', start] };
  await capture.click(start);
  await capture.waitFor(() => document.querySelector('ex-lead-review-walk h3')?.textContent.includes('Review 1 of 2'));
  await capture.waitFor(() => document.querySelector('ex-lead-review-walk ex-review-approval button'));
  await finish();
  assert.equal(await capture.evaluate(() => {
    const review = document.querySelector('ex-lead-review-walk');
    return review.scrollWidth > review.clientWidth && ['auto', 'scroll'].includes(getComputedStyle(review).overflowX);
  }), false, 'The review footer stays inside the panel');
  yield { name: 'dark-review-before-approval', selector: workspace, inspect: ['ex-lead-review-walk h3', 'ex-lead-review-walk ex-review-approval'] };
  await capture.press('j');
  await capture.waitFor(() => document.querySelector('ex-lead-review-walk h3')?.textContent.includes('Review 2 of 2'));
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-lead-review-walk ex-review-approval button')), false, 'An approval belongs only to its task');
  await capture.press('k');
  await capture.waitFor(() => document.querySelector('ex-lead-review-walk h3')?.textContent.includes('Review 1 of 2'));
  await capture.click('ex-lead-review-walk [aria-label="Exit review"]');
  await finish();

  await capture.click('ex-needs-you-list [data-needs-you-key="decision:32"] button.select');
  const viewChanges = 'ex-decision-queue-view .decision-review button';
  await capture.waitFor(selector => document.querySelector(selector), viewChanges);
  await waitTool('changes');
  await openTool('terminal');
  await capture.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'center' }), viewChanges);
  await capture.click(viewChanges);
  await waitTool('changes');
  await waitTask('Idempotent payment retries');
  const file = '#workspace-panel-changes .viewed[aria-label="Mark as viewed: src/payments/retry.ts"]';
  await capture.waitFor(selector => document.querySelector(selector), file);
  await capture.click(file);
  await capture.waitFor(() => document.querySelector('.decision-review')?.textContent?.includes('1 of 3') &&
    document.querySelector('#workspace-panel-changes ex-review-approval')?.textContent?.includes('1 of 3'));
  await finish();
  yield { name: 'dark-approval-with-its-diff', selector: workspace, inspect: [viewChanges, picker, 'ex-review-approval'] };
  await capture.click(lead);
  await finish();

  await capture.theme('light');
  await capture.reducedMotion(true);
  await capture.viewport(960, 760);
  await openTool('browser');
  await capture.waitFor(() => document.querySelector('ex-lead-tools .overview-title h3')?.textContent.includes('Pages and previews'));
  await capture.waitFor(() => document.querySelector('ex-app-shell main')?.hasAttribute('inert'));
  await finish();
  yield { name: 'light-compact-browser', selector: workspace, inspect: [rail, panel, picker, 'ex-app-shell main', 'ex-lead-tools .overview'] };
  await capture.click(tool('browser'));
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-hidden') === 'true', panel);
  assert.equal(await capture.evaluate(selector => !!document.querySelector(selector)?.getClientRects().length, rail), true);
  await capture.press('k', 2);
  await capture.waitFor(selector => document.activeElement?.matches(selector), field);
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('[role="dialog"]'));
  assert.equal(await capture.evaluate(selector => document.activeElement?.matches(selector), tool('browser')), true, 'Escape restores focus to the visible tool rail');
  await finish();
  yield { name: 'light-compact-panel-closed', selector: workspace, inspect: [rail, tool('browser'), 'ex-app-shell main'] };

  const customize = rail + ' [aria-label="Customize tools"]';
  await capture.click(customize);
  const settings = '[role="dialog"][aria-label="Customize tools"]';
  await capture.waitFor(selector => document.querySelector(selector)?.contains(document.activeElement), settings);
  await capture.click(settings + ' [aria-label="Show Browser on the tool rail"]');
  const moveTerminal = settings + ' [aria-label="Move Terminal up"]';
  for (let i = 0; i < 3; i++) await capture.click(moveTerminal);
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-keyshortcuts') === 'Alt+1', tool('terminal'));
  const handle = id => settings + ` [data-rail-setting="${id}"] .handle`;
  const from = await capture.rect(handle('artefacts')), to = await capture.rect(handle('code'));
  const x = from.x + from.width / 2, startY = from.y + from.height / 2, endY = to.y + 2;
  await capture.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y: startY, button: 'left', buttons: 1, clickCount: 1 });
  for (let step = 1; step <= 6; step++) {
    await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: startY + (endY - startY) * step / 6, button: 'left', buttons: 1 });
    await capture.settle();
  }
  await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: endY, button: 'left', clickCount: 1 });
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-keyshortcuts') === 'Alt+4', tool('artefacts'));
  await parkPointer();
  await finish();
  yield { name: 'light-customize-tools', selector: workspace, inspect: [settings, moveTerminal, settings + ' [role="switch"][aria-checked="false"]'] };
  await capture.click(settings + ' .done');
  await capture.waitFor(selector => document.activeElement?.matches(selector), customize);
  for (const type of ['keyDown', 'keyUp']) {
    await capture.cdp('Input.dispatchKeyEvent', { type, key: '1', code: 'Digit1', windowsVirtualKeyCode: 49, modifiers: 1 });
  }
  await waitTool('terminal');
  await capture.press('k', 2);
  await capture.waitFor(selector => document.activeElement?.matches(selector), field);
  await capture.fill(field, 'coupon brow');
  await capture.waitFor(() => document.querySelectorAll('[role="dialog"] [role="option"]').length === 1);
  await capture.press('Enter');
  await waitTask('Remove legacy coupon flow');
  await capture.waitFor(() => document.querySelector('ex-workspace-panels .tool-title')?.textContent?.trim() === 'Browser');
  assert.equal(await capture.evaluate(selector => !!document.querySelector(selector), tool('browser')), false, 'Search opens hidden tools without changing visibility preferences');
  await capture.click(customize);
  await capture.click(settings + ' footer button:first-child');
  await capture.click(settings + ' .done');
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-keyshortcuts') === 'Alt+3', tool('browser'));

  await capture.viewport(1512, 930);
  await capture.click(rail + ' [aria-label="Find a task or tool"]');
  await capture.waitFor(selector => document.activeElement?.matches(selector), field);
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-workspace-navigation [data-task-id="6800"]')), false);
  await capture.fill(field, 'brow archived invoices');
  await capture.waitFor(() => {
    const option = document.querySelector('[role="dialog"] [role="option"]');
    return option?.querySelector('.name')?.textContent === 'Browser' && option?.querySelector('.detail')?.textContent === 'Index archived invoices';
  });
  await finish();
  yield { name: 'light-search-beyond-sidebar', selector: workspace, inspect: [field, '[role="dialog"] [role="option"]'] };
  await capture.press('Enter');
  await waitTask('Index archived invoices');
  await waitTool('browser');
  assert.equal(await selected(lead, 'aria-current'), true, 'A result from another sidebar page opens without changing the lead chat');
}
