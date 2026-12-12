import assert from 'node:assert/strict';

/**
 * The production connected workspace with Leads on `/leads-workspace`
 * (`preview/leads-workspace-fixture.ts`: an isolated mock of the named lead
 * bridge methods and the engine's `leads` capability; no backend, no user data).
 * Covers the device opt-in, New → WorkStart Task/Lead with a kept draft and a
 * failed start, keyboard branch selection and launch on the exact Git ref,
 * answering a decision with the non-suggested option, the lead
 * view, taking over a led task and keyboard focus at each step.
 * Run against the component preview: `--url http://127.0.0.1:<port>`.
 */
export default async function* (capture) {
  const finish = async () => {
    await capture.waitFor(() => document.getAnimations().every(animation => !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
    await capture.settle();
  };
  const demo = fn => capture.component('ex-leads-workspace-demo', fn);
  const focused = () => capture.evaluate(() => {
    const active = document.activeElement;
    return active && active !== document.body ? `${active.tagName.toLowerCase()}${active.getAttribute('aria-label') ? `[${active.getAttribute('aria-label')}]` : ''} ${(active.textContent ?? '').trim().slice(0, 40)}` : 'body';
  });
  const clickText = async (selector, text) => {
    const index = await capture.evaluate((sel, label) => Array.from(document.querySelectorAll(sel)).findIndex(node => (node.getAttribute('aria-label') ?? node.textContent ?? '').trim().includes(label)), selector, text);
    assert.ok(index >= 0, `no ${selector} with “${text}”`);
    await capture.evaluate((sel, at) => { const node = document.querySelectorAll(sel)[at]; node.setAttribute('data-capture-target', ''); const box = node.getBoundingClientRect(); if (!node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))) node.scrollIntoView({ block: 'center', behavior: 'instant' }); }, selector, index);
    await capture.settle();
    await capture.click('[data-capture-target]');
    await capture.evaluate(() => document.querySelector('[data-capture-target]')?.removeAttribute('data-capture-target'));
  };
  /** Known integration gaps reported to their owner; logged, not fatal, so the rest of the flow is still verified. */
  const findings = [];
  const expectFocus = async (label) => { const at = await focused(); if (at === 'body') { findings.push(`focus fell to <body>: ${label}`); console.log(`FINDING focus fell to <body>: ${label}`); } return at; };
  const workspaceReady = () => capture.waitFor(() => document.querySelector('ex-machine-workspace ex-task-list'));

  await capture.viewport(1440, 900); await capture.theme('light'); await capture.reducedMotion(false);

  // 1. Fresh device: Leads are off until the person opts in from project settings.
  await capture.evaluate(() => { location.href = '/leads-workspace'; });
  await workspaceReady(); await finish();
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-lead-outline')), false, 'no lead surface before the opt-in');
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation header button[aria-label="New task"]:not(:disabled)'));
  await capture.waitFor(() => Array.from(document.querySelectorAll('ex-project-rail button')).some(node => (node.getAttribute('aria-label') ?? '').startsWith('Payments')));
  await finish();
  await clickText('ex-project-rail button', 'Payments'); await finish();
  // Initial workspace restoration can re-select All projects; wait until Payments has settled as the selection.
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation header h1')?.textContent?.trim() === 'Payments');
  await finish();
  if (await capture.evaluate(() => document.querySelector('ex-workspace-navigation header h1')?.textContent?.trim() !== 'Payments')) {
    await clickText('ex-project-rail button', 'Payments'); await finish();
    await capture.waitFor(() => document.querySelector('ex-workspace-navigation header h1')?.textContent?.trim() === 'Payments');
  }
  await capture.click('ex-workspace-navigation .project-title'); await finish();
  await clickText('ex-project-menu button', 'settings'); await finish();
  await clickText('.sheet .nav-item', 'Tasks'); await finish();
  await capture.waitFor(() => Array.from(document.querySelectorAll('.sheet ex-set-choice')).some(node => node.textContent.includes('Off')));
  await capture.evaluate(() => Array.from(document.querySelectorAll('.sheet ex-set-row')).find(node => node.textContent.includes('Show leads'))?.scrollIntoView({ block: 'center' }));
  await finish();
  yield { name: 'light-optin-settings', inspect: ['.sheet'] };
  await clickText('.sheet ex-set-choice button', 'Off'); await finish();
  await clickText('.cdk-overlay-container [role^=menuitem]', 'On'); await finish();
  await capture.press('Escape'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-outline .lead-row'));
  assert.equal(await capture.evaluate(() => document.querySelector('ex-workspace-navigation header ex-icon-button button')?.getAttribute('aria-label')), 'New task or lead');
  yield { name: 'light-opted-in-sidebar', inspect: ['ex-workspace-navigation'] };

  // 2. The sidebar + opens Lead; the switch offers Task and keeps the draft.
  const newWork = 'ex-workspace-navigation header button[aria-label="New task or lead"]';
  await capture.click(newWork); await finish();
  await capture.waitFor(() => document.querySelector('ex-work-start')?.getAttribute('data-mode') === 'lead');
  assert.equal(await capture.evaluate(() => document.activeElement?.matches('ex-work-start textarea')), true, 'New focuses the draft');
  yield { name: 'light-new-defaults-to-lead', inspect: ['ex-work-start'] };
  await clickText('ex-work-start .switch button', 'Task'); await finish();
  const branchTrigger = 'ex-work-start-branch-menu .trigger';
  const branchSearch = '.cdk-overlay-container input[aria-label="Search existing branches"]';
  await capture.waitFor(() => document.querySelector('ex-work-start-branch-menu .trigger:not(:disabled)'));
  await capture.fill('ex-work-start ex-composer textarea', 'Verify the release candidate');
  await capture.click(branchTrigger);
  await capture.waitFor(() => document.activeElement?.getAttribute('aria-label') === 'Search existing branches');
  await capture.fill(branchSearch, 'release/candidate');
  await capture.waitFor(() => document.querySelector('.cdk-overlay-container [role="option"]')?.textContent?.includes('origin/release/candidate'));
  await finish();
  yield { name: 'light-task-branch-picker', inspect: [branchTrigger, '.cdk-overlay-container [role="dialog"]'] };
  await capture.press('Enter');
  await capture.waitFor(() => !document.querySelector('.cdk-overlay-container [role="dialog"]'));
  assert.match(await capture.evaluate(selector => document.querySelector(selector)?.getAttribute('aria-label'), branchTrigger), /origin\/release\/candidate, existing branch/);
  assert.equal(await capture.evaluate(selector => document.activeElement === document.querySelector(selector), branchTrigger), true, 'the branch trigger regains focus');
  yield { name: 'light-task-existing-branch', inspect: ['ex-work-start ex-composer', branchTrigger] };
  await capture.click('ex-work-start ex-composer .send');
  await capture.waitFor(() => !document.querySelector('ex-work-start') && document.querySelector('ex-session-chat'));
  const taskStart = await demo(component => component.fixture.sentTaskStarts.at(-1));
  assert.equal(taskStart.mode, 'existing');
  assert.equal(taskStart.branch, 'refs/remotes/origin/release/candidate');
  assert.equal(taskStart.base, undefined);
  await capture.click(newWork); await finish();
  await capture.waitFor(() => document.querySelector('ex-work-start')?.getAttribute('data-mode') === 'lead');
  await clickText('ex-work-start .switch button', 'Task'); await finish();
  await capture.waitFor(() => document.querySelector('ex-work-start-branch-menu .trigger:not(:disabled)'));
  const draft = 'Make refunds idempotent, add a refund limit per merchant, and document both for integrators';
  await capture.fill('ex-work-start ex-composer textarea', draft); await finish();
  assert.match(await capture.evaluate(() => document.querySelector('ex-work-start ex-composer .send:not(.labelled)')?.getAttribute('aria-label') ?? ''), /Start task/);
  yield { name: 'light-workstart-task', inspect: ['ex-work-start'] };
  await capture.click('ex-work-start ex-agent-picker .trigger');
  await capture.waitFor(() => document.querySelector('ex-agent-menu [role="option"][data-label="Opus"]'));
  await finish();
  yield { name: 'light-workstart-agent-picker', inspect: ['ex-work-start ex-agent-picker', 'ex-agent-menu'] };
  await capture.click('ex-agent-menu [role="option"][data-label="Opus"]');
  await capture.press('Escape');
  await finish();
  await clickText('ex-work-start .switch button', 'Lead'); await finish();
  assert.equal(await capture.evaluate(() => document.querySelector('ex-work-start ex-composer textarea')?.value), draft, 'the draft survives the switch');
  const startPicker = 'ex-work-start ex-agent-picker .trigger';
  await capture.waitFor(sel => document.querySelector(sel)?.getAttribute('aria-label') === 'Adjust lead agent: Claude Code, Sonnet', startPicker);
  const leadHarnessNote = () => capture.waitFor(() => {
    const text = document.querySelector('ex-work-start .lead-harness-note')?.textContent ?? '';
    return text.includes('Assigned tasks default to Claude Code.');
  });
  await leadHarnessNote();
  await capture.click(startPicker);
  await capture.waitFor(() => document.querySelector('ex-agent-menu [role="radio"][aria-label="Antigravity"]'));
  await capture.click('ex-agent-menu [role="radio"][aria-label="Antigravity"]');
  await capture.waitFor(() => document.querySelector('ex-agent-menu [role="option"][data-label="Default model"]'));
  await finish();
  yield { name: 'light-antigravity-lead-picker', inspect: [startPicker, 'ex-agent-menu'] };
  await capture.click('ex-agent-menu [role="radio"][aria-label="Codex"]');
  const miniModel = 'ex-agent-menu [role="option"][data-label="GPT-6 Mini"]';
  const fullModel = 'ex-agent-menu [role="option"][data-label="GPT-6"]';
  await capture.waitFor(sel => document.querySelector(sel + ':not(:disabled)'), miniModel);
  await finish();
  yield { name: 'light-lead-model-picker', inspect: [startPicker, 'ex-agent-menu'] };
  await capture.click(miniModel);
  await capture.press('Escape');
  await finish();
  assert.equal(await capture.evaluate(sel => document.activeElement?.matches(sel), startPicker), true, 'the lead picker restores focus');
  assert.match(await capture.evaluate(() => document.querySelector('ex-work-start ex-composer .send:not(.labelled)')?.getAttribute('aria-label') ?? ''), /Start lead/);

  // A failed start keeps the draft, says why and offers Retry; Retry starts it.
  await demo(component => component.fixture.failLeadStartOnce());
  await capture.click('ex-work-start ex-composer .send');
  await capture.waitFor(() => document.querySelector('ex-work-start .error[role=alert]'));
  await finish();
  assert.equal(await capture.evaluate(() => document.querySelector('ex-work-start ex-composer textarea')?.value), draft);
  yield { name: 'light-workstart-lead-error', inspect: ['ex-work-start'] };
  await demo(component => component.fixture.holdLeadStartup());
  await capture.evaluate(() => document.querySelector('ex-work-start .error .link').focus());
  await capture.press('Enter');
  await capture.waitFor(() => Array.from(document.querySelectorAll('ex-lead-outline .lead-row .title')).some(node => node.textContent.includes('Make refunds idempotent')));
  await finish();
  await expectFocus('after Start lead');
  assert.equal(await capture.evaluate(() => {
    const row = document.querySelector('ex-lead-outline .lead-row.current');
    const caption = row?.querySelector('.caption');
    return !!caption && caption.getBoundingClientRect().bottom <= row.getBoundingClientRect().bottom + 1;
  }), true, 'the selected lead surface contains its caption');
  assert.equal(await demo(component => component.fixture.sentLeadCreates.length), 2, 'one failed and one retried create');
  assert.equal(await demo(component => component.fixture.sentLeadCreates.at(-1)?.taskPreset.provider), 'claude', 'delegated tasks use the default provider');
  assert.equal(await demo(component => component.fixture.sentLeadCreates.at(-1)?.leadAgent.model), 'gpt-6-mini', 'the chosen model starts the lead conversation');
  assert.equal(await demo(component => component.fixture.sentLeadCreates[0].requestId === component.fixture.sentLeadCreates[1].requestId), true, 'Retry reuses the request ID');
  const stage = label => capture.waitFor(text => document.querySelector('.startup-status h2')?.textContent?.trim() === text, label);
  await stage('Starting the lead');
  assert.equal(await capture.evaluate(() => document.querySelector('.startup-goal')?.textContent?.trim()), draft);
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-lead-panel')), false, 'no empty tasks panel during startup');
  yield { name: 'light-lead-starting-codex', inspect: ['.lead-preparing'] };
  await clickText('ex-lead-outline .lead-row .select', 'Checkout revamp'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-view ex-session-chat'));
  await clickText('ex-lead-outline .lead-row .select', 'Make refunds idempotent'); await finish();
  await stage('Starting the lead');
  await demo(component => component.fixture.advanceLeadStartup('failed'));
  await stage('Couldn’t start the lead');
  assert.match(await capture.evaluate(() => document.querySelector('.startup-status p')?.textContent ?? ''), /Could not start the Codex conversation/);
  assert.equal(await capture.evaluate(() => !!document.querySelector('.startup-status [data-status="running"]')), false);
  yield { name: 'light-lead-start-failed', inspect: ['.lead-preparing'] };
  await clickText('.lead-preparing button', 'Retry');
  await stage('Starting the lead');
  await capture.theme('dark'); await capture.viewport(1000, 760); await capture.reducedMotion(true); await finish();
  yield { name: 'dark-narrow-lead-starting-codex', inspect: ['.lead-preparing'] };
  await capture.theme('light'); await capture.viewport(1440, 900); await capture.reducedMotion(false); await finish();
  await demo(component => component.fixture.advanceLeadStartup('sending_goal'));
  await stage('Sending your goal');
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-lead-view ex-session-chat')), false, 'chat waits for goal acceptance');
  await demo(component => component.fixture.advanceLeadStartup());
  await capture.waitFor(() => document.querySelector('ex-lead-view ex-session-chat'));
  await finish();
  yield { name: 'light-lead-started', inspect: ['ex-lead-outline', 'ex-machine-workspace main'] };
  const chatPicker = 'ex-lead-view ex-agent-picker .trigger';
  await capture.waitFor(sel => document.querySelector(sel)?.getAttribute('aria-label') === 'Adjust agent: Codex, GPT-6 Mini', chatPicker);
  await capture.theme('dark'); await capture.viewport(1000, 760); await capture.reducedMotion(true); await finish();
  await capture.click(chatPicker);
  await capture.waitFor(sel => document.querySelector(sel + ':not(:disabled)'), fullModel);
  yield { name: 'dark-narrow-lead-chat-model-picker', inspect: [chatPicker, 'ex-agent-menu'] };
  await capture.click(fullModel); await finish();
  await capture.waitFor(sel => document.querySelector(sel)?.getAttribute('aria-label') === 'Adjust agent: Codex, GPT-6', chatPicker);
  await capture.press('Escape'); await finish();
  assert.equal(await capture.evaluate(sel => document.activeElement?.matches(sel), chatPicker), true, 'the chat picker restores focus');
  await capture.theme('light'); await capture.viewport(1440, 900); await capture.reducedMotion(false); await finish();

  // 3. Needs you → the decision alone in the queue; answer with the NON-suggested option by keyboard.
  await clickText('ex-machine-workspace button', 'Keep /v1/coupons'); await finish();
  await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card input[type=radio]'));
  await finish();
  await expectFocus('decision queue opened');
  yield { name: 'light-queue-open', inspect: ['ex-decision-queue'] };
  await capture.evaluate(() => document.querySelector('ex-decision-queue ex-decision-card input[type=radio]').focus());
  await capture.press('ArrowDown'); await finish();
  const picked = await capture.evaluate(() => document.querySelector('ex-decision-queue ex-decision-card input[type=radio]:checked')?.closest('label')?.textContent?.trim() ?? '');
  assert.match(picked, /Remove it now/, 'arrow keys pick the next (non-suggested) option');
  await clickText('ex-decision-queue ex-decision-card footer button', 'Send');
  await capture.waitFor(() => document.querySelector('ex-decision-queue .settled-line, ex-decision-queue ex-decision-card .settled-line')?.textContent?.includes('Remove it now'));
  await finish();
  assert.equal(await demo(component => component.fixture.sentAnswers.at(-1)?.choice), 'Remove it now', 'the exact choice reaches the platform');
  assert.equal(await demo(component => component.fixture.sentAnswers.at(-1)?.delegated), false);
  await expectFocus('after answering');
  yield { name: 'light-queue-answered-exact-choice', inspect: ['ex-decision-queue'] };

  // 4. The lead view: header (checkout chip, progress), plan record and chat.
  await clickText('ex-lead-outline .lead-row .select', 'Checkout revamp'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-header h1')?.textContent?.includes('Checkout revamp'));
  await capture.waitFor(() => document.querySelector('ex-lead-view ex-lead-plan, ex-lead-view ex-session-chat'));
  await finish();
  assert.equal(await capture.evaluate(() => document.querySelector('ex-lead-header .chip-text')?.textContent), 'payments-api');
  yield { name: 'light-lead-view', inspect: ['ex-lead-header', 'ex-lead-view', 'ex-lead-outline'] };

  // 5. Take over a led task from its owner line; it moves to your Tasks and focus stays on the new action.
  if (!(await capture.evaluate(() => Array.from(document.querySelectorAll('ex-lead-outline ex-session-row')).some(row => row.textContent.includes('Write the 3DS') && !row.closest('[inert]'))))) {
    await clickText('ex-lead-outline ex-task-group header .toggle', 'E2E checkout tests'); await finish();
  }
  await clickText('ex-lead-outline ex-session-row button', 'Write the 3DS'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-owner-line [data-owner-action]'));
  await finish();
  // A led worker's chat keeps its ordinary controls.
  assert.doesNotMatch(await capture.evaluate(() => document.querySelector('ex-session-chat ex-composer ex-permission-picker button')?.getAttribute('aria-label') ?? 'Permissions'), /^Autonomy/);
  yield { name: 'light-led-session-owner-line', inspect: ['ex-lead-owner-line', 'ex-workspace-task-header'] };
  await capture.evaluate(() => document.querySelector('ex-lead-owner-line [data-owner-action]').focus());
  await capture.press('Enter');
  await capture.waitFor(() => document.activeElement?.hasAttribute('data-cancel-task'));
  assert.equal(await demo(component => component.fixture.sentReleases.length), 0);
  await capture.press('Tab'); await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-lead-owner-line [data-owner-action]')?.textContent?.includes('Give back'));
  await finish();
  assert.equal(await demo(component => component.fixture.sentReleases.at(-1)?.taskId), 23);
  assert.equal(await capture.evaluate(() => Array.from(document.querySelectorAll('ex-task-list ex-task-group .title')).some(node => node.textContent.includes('E2E checkout tests'))), true, 'the task moved to your Tasks');
  const ownerFocus = await expectFocus('after Take over');
  if (ownerFocus !== 'body') assert.match(ownerFocus, /Give back/, 'focus moves to Give back');
  yield { name: 'light-took-over', inspect: ['ex-lead-owner-line', 'ex-task-list', 'ex-toast'] };

  // 6. Dark, narrow, reduced motion; the shell shortcuts (Ctrl on Windows/Linux, ⌘ on macOS).
  const CTRL = process.platform === 'darwin' ? 4 : 2;
  await capture.theme('dark'); await capture.viewport(1000, 760); await capture.reducedMotion(true); await finish();
  await capture.press('i', CTRL);
  await capture.waitFor(() => document.querySelector('ex-decision-queue'));
  await finish();
  await expectFocus('Ctrl+I opened the queue');
  yield { name: 'dark-narrow-queue-shortcut', inspect: ['ex-decision-queue'] };
  await capture.press('l', CTRL);
  await capture.waitFor(() => document.querySelector('ex-work-start')?.getAttribute('data-mode') === 'lead');
  await capture.press('n', CTRL);
  await capture.waitFor(() => document.querySelector('ex-work-start')?.getAttribute('data-mode') === 'task');
  await capture.click(newWork);
  await capture.waitFor(() => document.querySelector('ex-work-start')?.getAttribute('data-mode') === 'lead');
  await leadHarnessNote();
  await capture.hover('ex-work-start h1');
  await finish();
  yield { name: 'dark-narrow-workstart-lead', inspect: ['ex-work-start'] };
  await capture.click('ex-work-start ex-agent-picker .trigger');
  await capture.waitFor(sel => document.querySelector(sel), miniModel);
  await finish();
  yield { name: 'dark-lead-model-picker', inspect: ['ex-work-start ex-agent-picker', 'ex-agent-menu'] };
  await capture.press('Escape');
  await finish();
  await clickText('ex-lead-outline .lead-row .select', 'Checkout revamp'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-header h1')?.textContent?.includes('Checkout revamp'));
  await finish();
  const header = await capture.evaluate(() => {
    const title = document.querySelector('ex-lead-header h1');
    const chip = document.querySelector('ex-lead-header .chip-text');
    return { truncated: title.scrollWidth > title.clientWidth, chipText: Math.round(chip.getBoundingClientRect().width), label: getComputedStyle(document.querySelector('ex-lead-header .label')).display };
  });
  assert.equal(header.label, 'none', 'the progress label goes first');
  if (header.truncated) assert.ok(header.chipText <= 1, `the chip collapses to its icon before the title shrinks (chip text ${header.chipText}px)`);
  yield { name: 'dark-narrow-lead-view', inspect: ['ex-lead-header', 'ex-lead-view'] };

  // TaskHeader (plan §9.6): the diff stat goes first, then the branch to its icon; the title shrinks last.
  await clickText('ex-task-list ex-session-row button', 'Guard concurrent'); await finish();
  await capture.waitFor(() => document.querySelector('ex-task-header h1'));
  await finish();
  const task = await capture.evaluate(() => {
    const title = document.querySelector('ex-task-header h1');
    const branch = document.querySelector('ex-task-header .branch-name');
    const add = document.querySelector('ex-task-header ex-git-bar .stat .add');
    return { width: Math.round(document.querySelector('ex-task-header header').getBoundingClientRect().width),
      titleTruncated: title.scrollWidth > title.clientWidth,
      branchTruncated: branch ? branch.scrollWidth > branch.clientWidth || branch.getBoundingClientRect().width <= 1 : null,
      diffShown: add ? getComputedStyle(add).display !== 'none' : null };
  });
  console.log(`TASK_HEADER ${JSON.stringify(task)}`);
  if (task.titleTruncated) assert.equal(task.branchTruncated, true, 'the branch yields before the title');
  if (task.width <= 720 && task.diffShown !== null) assert.equal(task.diffShown, false, 'the diff stat hides first');
  yield { name: 'dark-narrow-task-header', inspect: ['ex-task-header'] };

  // 7. Close a lead, then find it under Closed: bounded history, a read-only chat and plan, Rules only.
  await capture.theme('light'); await capture.viewport(1440, 900); await capture.reducedMotion(false); await finish();
  await clickText('ex-lead-outline .lead-row .select', 'Make refunds idempotent'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-header h1')?.textContent?.includes('Make refunds idempotent'));
  // The lead's host chat: no Plan/Code, permission or preset changes; its own labelled autonomy instead.
  await capture.waitFor(() => document.querySelector('ex-lead-view ex-composer ex-permission-picker button'));
  await finish();
  const host = await capture.evaluate(() => ({
    modeToggle: !!document.querySelector('ex-lead-view ex-composer ex-mode-toggle'),
    presets: !!document.querySelector('ex-lead-view ex-session-chat .presets, ex-lead-view ex-session-chat ex-preset-picker'),
    picker: document.querySelector('ex-lead-view ex-composer ex-permission-picker button')?.getAttribute('aria-label'),
    text: document.querySelector('ex-lead-view ex-composer ex-permission-picker .permission-label')?.textContent?.trim(),
  }));
  console.log(`LEAD_HOST ${JSON.stringify(host)}`);
  assert.equal(host.modeToggle, false, 'no Plan/Code toggle in a lead host chat');
  assert.match(host.picker ?? '', /^Autonomy: /);
  assert.match(host.text ?? '', /^Autonomy: /);
  await capture.click('ex-lead-view ex-composer ex-permission-picker button'); await finish();
  await clickText('.cdk-overlay-container .picker .choice', 'Ask first'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-view ex-composer ex-permission-picker .permission-label')?.textContent?.includes('Ask first'));
  yield { name: 'light-lead-host-autonomy', inspect: ['ex-lead-view ex-composer'] };
  await capture.click('ex-lead-header button.more'); await finish();
  await clickText('.cdk-overlay-container [role^=menuitem]', 'Close lead'); await finish();
  // With no open tasks there is nothing to choose: one Close lead.
  await capture.waitFor(() => Array.from(document.querySelectorAll('ex-lead-view .lead-editor.close button')).some(node => node.textContent.trim() === 'Close lead'));
  assert.equal(await capture.evaluate(() => Array.from(document.querySelectorAll('ex-lead-view .lead-editor.close button')).some(node => /mine|Stop/.test(node.textContent))), false, 'no open-task choice without open tasks');
  yield { name: 'light-close-lead-preview', inspect: ['ex-lead-view .lead-editor'] };
  await clickText('ex-lead-view .lead-editor.close button', 'Close lead'); await finish();
  await capture.waitFor(() => !Array.from(document.querySelectorAll('ex-lead-outline .lead-row .title')).some(node => node.textContent.includes('Make refunds idempotent')));
  await expectFocus('after closing a lead');

  await clickText('ex-workspace-navigation footer button', 'Closed tasks'); await finish();
  await capture.waitFor(() => document.querySelectorAll('ex-closed-leads .row').length > 0);
  await finish();
  const closedFirst = await capture.evaluate(() => Array.from(document.querySelectorAll('ex-closed-leads .row .title')).map(node => node.textContent.trim()));
  assert.match(closedFirst[0] ?? '', /Make refunds idempotent/, 'the lead just closed comes first');
  assert.ok(closedFirst.length >= 24 && closedFirst.length <= 27, 'closed history reads bounded pages');
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-lead-outline')), false, 'the open lead list stays out of Closed');
  yield { name: 'light-closed-history', inspect: ['ex-closed-leads'] };
  // The next page loads as the end of the list nears; there is no “More” button.
  await capture.evaluate(() => document.querySelector('ex-closed-leads .row:last-of-type')?.scrollIntoView({ block: 'end' }));
  await capture.waitFor(() => document.querySelectorAll('ex-closed-leads .row').length === 27);
  await finish();
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-closed-leads .reach-end')), false, 'no more pages');
  assert.equal(await capture.evaluate(() => Array.from(document.querySelectorAll('ex-closed-leads button')).some(node => /more/i.test(node.textContent))), false, 'no “More” button');

  await clickText('ex-closed-leads .row', 'Make refunds idempotent'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-view ex-composer textarea')?.getAttribute('placeholder')?.includes('read only'));
  await finish();
  const archived = await capture.evaluate(() => ({
    composerDisabled: document.querySelector('ex-lead-view ex-composer textarea')?.disabled === true || document.querySelector('ex-lead-view ex-composer textarea')?.readOnly === true,
    placeholder: document.querySelector('ex-lead-view ex-composer textarea')?.getAttribute('placeholder'),
    panelToggle: !!document.querySelector('ex-lead-header .progress-toggle, ex-lead-header button[aria-label^="Show tasks"], ex-lead-header button[aria-label^="Hide tasks"]'),
    tasksPanel: !!document.querySelector('ex-lead-panel'),
    current: document.querySelector('ex-closed-leads .row[aria-current="true"] .title')?.textContent?.trim(),
  }));
  console.log(`ARCHIVED ${JSON.stringify(archived)}`);
  assert.equal(archived.placeholder, 'This lead is closed · its chat is read only');
  assert.equal(archived.panelToggle, false, 'no panel controls for a closed lead');
  assert.equal(archived.tasksPanel, false, 'no live Tasks panel for a closed lead');
  assert.match(archived.current ?? '', /Make refunds idempotent/);
  await expectFocus('after opening a closed lead');
  yield { name: 'light-closed-lead-readonly', inspect: ['ex-lead-header', 'ex-lead-view', 'ex-closed-leads'] };

  await capture.click('ex-lead-header button.more'); await finish();
  const menu = await capture.evaluate(() => Array.from(document.querySelectorAll('.cdk-overlay-container [role^=menuitem]')).map(node => node.textContent.trim()));
  assert.equal(menu.length, 1, `only Rules for a closed lead (got ${menu.join(', ')})`);
  assert.match(menu[0], /Rules/);
  await clickText('.cdk-overlay-container [role^=menuitem]', 'Rules'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-view .lead-editor.rules .rule'));
  await finish();
  assert.equal(await capture.evaluate(() => Array.from(document.querySelectorAll('ex-lead-view .lead-editor.rules button')).some(node => node.textContent.includes('Revoke'))), false, 'rules are read only');
  const rulesFocus = await expectFocus('after opening Rules');
  if (rulesFocus !== 'body') assert.match(rulesFocus, /Done/, 'focus moves into the rules list');
  yield { name: 'light-closed-lead-rules', inspect: ['ex-lead-view .lead-editor'] };

  // Reopening history reads a fresh first page; the open list comes back unchanged.
  await clickText('ex-workspace-navigation footer button', 'Active tasks'); await finish();
  await capture.waitFor(() => document.querySelector('ex-lead-outline') && !document.querySelector('ex-closed-leads'));
  await clickText('ex-workspace-navigation footer button', 'Closed tasks'); await finish();
  await capture.waitFor(() => document.querySelectorAll('ex-closed-leads .row').length === 24);
  assert.match(await capture.evaluate(() => document.querySelector('ex-closed-leads .row .title')?.textContent ?? ''), /Make refunds idempotent/);
  await capture.theme('dark'); await finish();
  yield { name: 'dark-closed-history-reopened', inspect: ['ex-closed-leads'] };

  console.log(`FINDINGS ${JSON.stringify(findings)}`);
}
