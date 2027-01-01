import assert from 'node:assert/strict';

/** Production components and the isolated goal story. No agents or real pushes. */
export default async function* (capture) {
  const has = css => capture.waitFor(selector => !!document.querySelector(selector), css);
  const phase = value => has('ex-lead-result .hero[data-phase="' + value + '"]');
  const scene = name => capture.component('ex-lead-next-demo', (demo, value) => demo.show(value), name);
  const theme = dark => capture.component('ex-lead-next-demo', (demo, value) => demo.dark.set(value), dark);
  const scroll = css => capture.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'center', behavior: 'instant' }), css);
  const settled = () => capture.motion.finish();
  const open = async css => { await scroll(css); await settled(); await capture.click(css); };
  const visible = () => capture.evaluate(() => [...document.querySelectorAll('ex-workspace-panels [role="tabpanel"]:not([hidden])')].map(tab => tab.id));
  const size = async () => {
    const overflow = await capture.evaluate(() => [...document.querySelectorAll('ex-lead-result, ex-lead-place .reading, ex-desk .scroll, ex-lead-progress .scroll, ex-lead-form')]
      .filter(el => el.scrollWidth > el.clientWidth + 2).map(el => [el.localName, el.scrollWidth, el.clientWidth]));
    assert.deepEqual(overflow, []);
  };
  await capture.viewport(1640, 1010);
  await has('ex-lead-next-demo');
  await theme(true);
  await phase('ready');
  await has('ex-lead-progress .story');
  await settled();
  assert.deepEqual(await visible(), ['workspace-panel-progress']);
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-check').length), 6);
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-place aside, ex-lead-place .add, ex-lead-bar, ex-lead-check img').length), 0);
  yield { name: 'ready', inspect: ['ex-lead-result', 'ex-lead-progress', 'ex-composer'] };

  await open('ex-lead-check:first-child .check');
  await capture.waitFor(() => document.querySelectorAll('ex-lead-check:first-child .shots img').length === 4);
  await settled();
  yield { name: 'image-proof', inspect: ['ex-lead-check:first-child .shots'] };
  await open('ex-lead-check:first-child .shots button:first-child');
  await has('#workspace-panel-artefacts:not([hidden]) ex-artefacts img');
  assert.deepEqual(await visible(), ['workspace-panel-artefacts']);
  await settled();
  yield { name: 'pinned-proof', inspect: ['ex-artefacts', 'ex-lead-result'] };
  await capture.click('ex-lead-result .diff');
  await has('#workspace-panel-changes:not([hidden])');
  assert.deepEqual(await visible(), ['workspace-panel-changes']);
  await capture.click('[data-panel-tool="progress"]');
  await has('ex-lead-progress .story');
  await open('ex-lead-check:nth-child(5) .check');
  await capture.waitFor(() => !document.querySelector('ex-lead-check .shots img'));
  await settled();
  yield { name: 'timing', inspect: ['ex-lead-check:nth-child(5) .race', 'ex-lead-progress .story'] };

  await capture.click('ex-lead-place .dots');
  await has('ex-dropdown-menu [role="menuitem"]');
  await capture.press('End');
  await capture.press('Enter');
  const slots = 'ex-lead-form [aria-label="Agents at once"]';
  await has(slots);
  await settled();
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).value, slots), '');
  await capture.fill(slots, '4');
  await capture.fill('ex-lead-form [aria-label="Assignments in total"]', '30');
  yield { name: 'limits', inspect: ['ex-lead-form', slots] };
  await capture.click('ex-lead-form button[data-variant="primary"]');
  await has('ex-lead-place .form[inert]');
  assert.ok(await capture.evaluate(() => document.activeElement?.matches('ex-lead-place .dots')));
  await settled();

  await scene('failed');
  await phase('fixing');
  await settled();
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-check [data-state="failed"].check').length), 1);
  yield { name: 'fixing', inspect: ['ex-lead-result .hero', 'ex-lead-progress'] };
  await scene('ready');
  await phase('ready');
  await settled();
  await open('ex-lead-result .end[data-kind="untested"] button');
  await has('ex-session-chat ex-lead-reply');
  await settled();
  yield { name: 'sent', inspect: ['ex-lead-reply', 'ex-composer'] };
  await capture.click('.desk-link');
  await has('ex-desk-reply .field, ex-desk-reply .head');
  await capture.waitFor(() => document.querySelector('ex-desk-reply')?.textContent.includes('I started'));
  await settled();
  yield { name: 'away-reply', inspect: ['ex-desk-reply', 'ex-desk .overview'] };
  await open('ex-desk header button[aria-label="Jump to replies"]');
  await capture.waitFor(() => document.activeElement?.matches('ex-desk-reply .acts button:first-child'));
  await capture.press('Enter');
  await capture.waitFor(() => document.activeElement?.matches('ex-desk-reply textarea'));
  await capture.fill('ex-desk-reply textarea', 'How did you check that?');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-desk-reply .asked')?.textContent.includes('How did you'));
  await capture.waitFor(() => !!document.querySelector('ex-desk-reply .acts'));
  await open('ex-desk-reply .acts button:last-child');
  await capture.waitFor(() => !document.querySelector('ex-desk-reply'));

  await scene('ready');
  await phase('ready');
  await theme(false);
  await capture.viewport(1320, 820);
  await capture.settle();
  await settled();
  await capture.waitFor(() => {
    const button = document.querySelector('ex-lead-result .ways button[data-variant="primary"]');
    const box = button?.getBoundingClientRect();
    return box && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  await size();
  await capture.click('ex-lead-result .ways button[data-variant="primary"]');
  await phase('done');
  await settled();
  yield { name: 'accepted', inspect: ['ex-lead-result .hero', 'ex-lead-progress'] };
  await capture.click('ex-lead-result .ways button[data-variant="primary"]');
  await has('[role="dialog"].confirm');
  // An unrelated live refresh must not close the dialog or change the approval.
  await capture.component('ex-machine-workspace', workspace => workspace.leads.retry());
  await settled();
  assert.ok(await capture.evaluate(() => !!document.querySelector('.confirm:not([inert]) button[data-variant="primary"]:enabled')));
  assert.ok(await capture.evaluate(() => document.querySelector('.confirm')?.textContent.includes('origin/feat/review-languages')));
  yield { name: 'confirm-push', inspect: ['[role="dialog"].confirm'] };
  // Another window accepted a plan edit while the person was reading.
  await capture.component('ex-lead-next-demo', async demo => {
    const page = await demo.fixture.leads.page();
    const target = page.value.items.find(card => card.accepted);
    const detail = await demo.fixture.leads.detail('', target.task);
    await demo.fixture.leads.change('', { task: target.task, requestId: globalThis.crypto.randomUUID(), revision: target.revision,
      command: {action:'limits', limits:{ ...detail.value.goal.limits, parallel:2 }} });
  });
  await has('.confirm:not([inert]) [role="alert"]');
  assert.ok(await capture.evaluate(() => document.querySelector('.confirm button[data-variant="primary"]')?.disabled));
  yield { name: 'changed-during-confirmation', inspect: ['[role="dialog"].confirm'] };
  await capture.press('Escape');
  await settled();
  await capture.waitFor(() => !document.querySelector('[role="dialog"].confirm'));
  assert.ok(await capture.evaluate(() => document.activeElement?.matches('ex-lead-result .ways button[data-variant="primary"]')));
  await capture.click('ex-lead-result .ways button[data-variant="primary"]');
  await has('.confirm');
  await settled();
  await capture.click('.confirm button[data-variant="primary"]');
  await capture.waitFor(() => !!document.querySelector('ex-desk')?.textContent.includes('Recently closed'));
  await settled();
  yield { name: 'closed', inspect: ['ex-desk .overview'] };
  await open('ex-desk .part:last-child .won button');
  await capture.waitFor(() => !document.querySelector('ex-desk')?.textContent.includes('Recently closed'));

  await capture.viewport(930, 760);
  await capture.reducedMotion(true);
  await scene('planning');
  await phase('planning');
  await settled();
  if (await capture.evaluate(() => document.querySelector('.workspace > main')?.hasAttribute('inert'))) await capture.click('ex-workspace-panels button[aria-label="Close side panel"]');
  await size();
  yield { name: 'planning', inspect: ['ex-lead-result', 'ex-composer'] };
  await scene('building');
  await phase('building');
  await settled();
  assert.ok(await capture.evaluate(() => [...document.querySelectorAll('ex-goal-ring, ex-doing-line')].every(el => el.getAnimations({subtree:true}).every(a => a.playState !== 'running'))));
  await size();
  yield { name: 'building', inspect: ['ex-lead-result .hero', 'ex-composer'] };
  await capture.fill('ex-session-chat ex-composer textarea', 'Check the keyboard path');
  await capture.press('Enter');
  await has('ex-session-chat ex-lead-reply');
  await capture.waitFor(() => !!document.querySelector('ex-lead-reply .chip'));
  await capture.waitFor(() => document.querySelector('ex-lead-reply .words')?.textContent.includes('I started'));
  await size();
  yield { name: 'new-task', inspect: ['ex-lead-reply .chip', 'ex-composer'] };

  // When nobody is fixing the failed check any more, offer a way back in.
  await capture.viewport(1440, 900);
  await scene('failed');
  await phase('fixing');
  await capture.component('ex-lead-next-demo', demo => demo.fixture.liveSessionStatus(2110, 'done'));
  await phase('failed');
  await capture.click('.desk-link');
  await has('ex-desk .concern');
  await settled();
  assert.ok(await capture.evaluate(() => document.querySelector('ex-desk .concern')?.textContent.includes('Needs work')));
  assert.equal(await capture.evaluate(() => [...document.querySelectorAll('ex-desk .live')].some(row => row.textContent.includes('Color every language'))), false);
  yield { name: 'needs-work', inspect: ['ex-desk .concern', 'ex-desk .overview'] };
  await open('ex-desk .concern');
  await phase('failed');
  await has('ex-lead-result .ways button[data-variant="primary"]');
  assert.ok(await capture.evaluate(() => document.querySelector('ex-lead-result .ways')?.textContent.includes('Ask for a fix')));

  // The keyboard path from the Desk creates a new goal in its own workspace.
  await capture.click('.desk-link');
  await open('ex-desk .new');
  await has('ex-lead-form.new-work textarea');
  await capture.fill('ex-lead-form.new-work textarea', 'Redesign the status bar across the workspace');
  await capture.waitFor(() => document.querySelector('ex-lead-form .types [aria-checked="true"]')?.textContent.includes('lead'));
  await capture.waitFor(() => !!document.querySelector('ex-lead-form .actions [data-variant="primary"]:enabled'));
  await capture.press('Enter', 2);
  await phase('planning');
  await capture.waitFor(() => document.querySelector('ex-lead-result')?.textContent.includes('Redesign the status bar'));
  await settled();
  await size();
  yield { name: 'new-lead', inspect: ['ex-lead-result', 'ex-composer'] };

  // Restarted work has no live timer until a person resumes delivery.
  await capture.component('ex-lead-next-demo', demo => {
    const task = demo.fixture.rows.tasks.find(row => row.name.startsWith('Redesign the status bar')).id;
    const session = demo.fixture.rows.sessions.find(row => row.taskId === task).id;
    demo.fixture.liveSessionStatus(session, 'done');
    demo.fixture.leads.message(task, {id:globalThis.crypto.randomUUID(), text:'Check the colours', state:'waiting', held:true, reply:'', tasks:[], at:Date.now()});
  });
  await capture.waitFor(() => document.querySelector('ex-lead-reply')?.textContent.includes('Queue paused'));
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-reply ex-live-clock').length), 0);
  await capture.click('.desk-link');
  await capture.waitFor(() => document.querySelector('ex-desk-reply')?.textContent.includes('Queue paused'));
  await settled();
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-desk-reply ex-live-clock').length), 0);
  yield { name: 'queue-paused', inspect: ['ex-desk-reply'] };
  await open('ex-desk-reply .body button[data-variant="ghost"]');
  await has('ex-lead-place .record');
}
