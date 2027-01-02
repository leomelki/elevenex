import assert from 'node:assert/strict';

/** Production components and the isolated goal story. No agents or real pushes. */
export default async function* (capture) {
  const has = css => capture.waitFor(selector => !!document.querySelector(selector), css);
  const gone = css => capture.waitFor(selector => !document.querySelector(selector), css);
  const reads = (css, words) => capture.waitFor((selector, text) => !!document.querySelector(selector)?.textContent.includes(text), css, words);
  const count = css => capture.evaluate(selector => document.querySelectorAll(selector).length, css);
  const focused = css => capture.waitFor(selector => !!document.activeElement?.matches(selector), css);
  const phase = value => has('ex-lead-strip ex-goal-ring[data-phase="' + value + '"]');
  const scene = name => capture.component('ex-lead-next-demo', (demo, value) => demo.show(value), name);
  const theme = dark => capture.component('ex-lead-next-demo', (demo, value) => demo.dark.set(value), dark);
  const settled = () => capture.motion.finish();
  const open = async css => {
    await capture.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'center', behavior: 'instant' }), css);
    await settled();
    await capture.click(css);
  };
  const visible = () => capture.evaluate(() => [...document.querySelectorAll('ex-workspace-panels [role="tabpanel"]:not([hidden])')].map(tab => tab.id));
  const size = async () => {
    const overflow = await capture.evaluate(() => [...document.querySelectorAll('ex-lead-result, ex-lead-strip, ex-lead-dock .scroll, ex-lead-place .reading, ex-desk .scroll, ex-lead-progress .scroll, ex-lead-form')]
      .filter(el => el.scrollWidth > el.clientWidth + 2).map(el => [el.localName, el.scrollWidth, el.clientWidth]));
    assert.deepEqual(overflow, []);
  };
  const closePanel = async () => {
    if (await capture.evaluate(() => document.querySelector('.workspace > main')?.hasAttribute('inert'))) await capture.click('ex-workspace-panels button[aria-label="Close side panel"]');
  };
  const strip = 'ex-lead-strip .over', card = 'ex-session-chat [chatComposer] > ex-lead-dock .next', question = 'ex-session-chat [chatComposer] > ex-lead-dock .question';
  const review = card + ' .ways button:first-child', main = card + ' .ways button[data-variant="primary"]';

  // The conversation is the page. A finished result waits over the composer.
  await capture.viewport(1640, 1010);
  await has('ex-lead-next-demo');
  await theme(true);
  await phase('ready');
  await has(card);
  await has('ex-session-chat ex-turn');
  await settled();
  assert.deepEqual(await visible(), ['workspace-panel-progress']);
  assert.equal(await count('ex-lead-result, ex-lead-place .tabs'), 0);
  assert.equal(await count('ex-lead-progress .task .agent ex-agent-mark'), 3);
  yield { name: 'ready', inspect: [card, 'ex-lead-strip', 'ex-lead-progress', 'ex-composer'] };

  // It opens to everything behind it, from the card or from the line above, and back.
  await capture.motion.freeze();
  await capture.click(review);
  await has('ex-lead-result .hero');
  yield* capture.frames('result-motion', [0, 120, 320], ['#lead-result', 'ex-lead-strip']);
  await settled();
  await capture.motion.play();
  await focused(strip);
  assert.equal(await count('ex-lead-check'), 6);
  assert.equal(await count('ex-lead-check img'), 0);
  assert.equal(await count(card), 0);
  yield { name: 'result', inspect: ['ex-lead-result .hero', 'ex-lead-result .repos', 'ex-session-chat'] };
  await open('ex-lead-check:first-child .check');
  await capture.waitFor(() => document.querySelectorAll('ex-lead-check:first-child .shots img').length === 4);
  await settled();
  yield { name: 'image-proof', inspect: ['ex-lead-check:first-child .shots'] };
  await open('ex-lead-check:first-child .shots button:first-child');
  await has('#workspace-panel-artefacts:not([hidden]) ex-artefacts img');
  assert.deepEqual(await visible(), ['workspace-panel-artefacts']);

  // Each repository opens its own comparison.
  await open('ex-lead-result .repo:nth-of-type(2) button');
  await has('#workspace-panel-changes:not([hidden]) ex-session-chat-review');
  await capture.waitFor(() => document.querySelector('ex-workspace-panels .panel-task')?.textContent.includes('Color every language'));
  await settled();
  yield { name: 'other-repository', inspect: ['ex-lead-result .repos', 'ex-workspace-panels'] };
  await capture.click('ex-lead-strip button[data-variant]');
  await has('ex-dropdown-menu [role="menuitem"]');
  assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll('ex-dropdown-menu [role="menuitem"]')].map(item => item.textContent.trim())), ['elevenex', 'syntax-kit']);
  await capture.press('Enter');
  await gone('ex-dropdown-menu');
  await capture.click('[data-panel-tool="progress"]');
  await has('ex-lead-progress .story');
  await open('ex-lead-check:nth-child(5) .check');
  await capture.waitFor(() => !document.querySelector('ex-lead-check .shots img'));
  await settled();
  yield { name: 'timing', inspect: ['ex-lead-check:nth-child(5) .race', 'ex-lead-progress .story'] };
  // A question about one check goes to the composer with what it is about.
  await open('ex-lead-check:nth-child(5) .foot button');
  await reads('ex-session-chat .destination', 'About the check');
  await focused('ex-composer textarea');
  await capture.press('Escape');

  // The lead chooses the agents. A preset can be pinned for each role, and limits are optional.
  await capture.click('ex-lead-place .dots');
  await has('ex-dropdown-menu [role="menuitem"]');
  await capture.press('End');
  await capture.press('Enter');
  const slots = 'ex-lead-form [aria-label="Agents at once"]';
  await has(slots);
  await reads('ex-lead-form .about', 'The lead picks an agent for each task');
  await settled();
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).value, slots), '');
  await capture.fill(slots, '4');
  await capture.fill('ex-lead-form [aria-label="Assignments in total"]', '30');
  yield { name: 'agents-and-limits', inspect: ['ex-lead-form', slots] };
  await capture.click('ex-lead-form button[data-variant="primary"]');
  await has('ex-lead-place .form[inert]');
  await focused('ex-lead-place .dots');

  await scene('failed');
  await phase('fixing');
  await settled();
  assert.equal(await count('ex-lead-check .check[data-state="failed"]'), 1);
  yield { name: 'fixing', inspect: ['ex-lead-strip', 'ex-lead-progress'] };
  // A task says who works on it, and why.
  await capture.click('ex-lead-progress [data-worker="211"]');
  await reads('ex-lead-place .assignment .who', 'gpt-6.3-astra · High');
  await capture.click('ex-lead-place .assignment .disclose');
  await reads('ex-lead-place .assignment dl', 'Good at long, careful edits');
  await reads('ex-lead-place .assignment dl', 'elevenex');
  await settled();
  yield { name: 'task-agent', inspect: ['ex-lead-place .assignment', 'ex-lead-progress [data-worker="211"]'] };
  await scene('ready');
  await phase('ready');
  await open('ex-lead-result .end[data-kind="untested"] button');
  await has('ex-session-chat ex-lead-reply');
  await settled();
  yield { name: 'sent', inspect: ['ex-lead-reply', 'ex-composer'] };

  // The answer also waits on the Desk.
  await capture.click('.desk-link');
  await reads('ex-desk-reply', 'I started');
  await settled();
  yield { name: 'away-reply', inspect: ['ex-desk-reply', 'ex-desk .overview'] };
  await open('ex-desk header button[aria-label="Jump to replies"]');
  await focused('ex-desk-reply .acts button:first-child');
  await capture.press('Enter');
  await focused('ex-desk-reply textarea');
  await capture.fill('ex-desk-reply textarea', 'How did you check that?');
  await capture.press('Enter');
  await reads('ex-desk-reply .asked', 'How did you');
  await has('ex-desk-reply .acts');
  await open('ex-desk-reply .acts button:last-child');
  await gone('ex-desk-reply');

  // Accepting and closing, both from the conversation. One dialog for both repositories.
  await scene('ready');
  await phase('ready');
  if (await count('ex-lead-result')) await capture.click(strip);
  await theme(false);
  await capture.viewport(1320, 820);
  await capture.settle();
  await has(card);
  await settled();
  await size();
  await capture.click(main);
  await phase('done');
  await reads(main, 'Push and close');
  await settled();
  yield { name: 'accepted', inspect: [card, 'ex-lead-progress'] };
  await capture.click(main);
  await has('[role="dialog"].confirm');
  // An unrelated live refresh must not close the dialog or change the approval.
  await capture.component('ex-machine-workspace', workspace => workspace.leads.retry());
  await settled();
  const push = '.confirm:not([inert]) button[data-variant="primary"]';
  assert.ok(await capture.evaluate(selector => document.querySelector(selector)?.disabled === false, push));
  assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll('.confirm li')].map(row => row.textContent.replace(/\s+/g, ' ').trim())),
    ['elevenex Push 05c3dfd826 to origin/feat/review-languages', 'syntax-kit Push b7714f0c9d to origin/feat/review-languages']);
  yield { name: 'confirm-push', inspect: ['[role="dialog"].confirm'] };
  // Another window accepted a plan edit while the person was reading.
  await capture.component('ex-lead-next-demo', async demo => {
    const page = await demo.fixture.leads.page();
    const target = page.value.items.find(card => card.accepted);
    const detail = await demo.fixture.leads.detail('', target.task);
    await demo.fixture.leads.change('', { task: target.task, requestId: globalThis.crypto.randomUUID(), revision: target.revision,
      command: { action: 'limits', limits: { ...detail.value.goal.limits, parallel: 2 } } });
  });
  await has('.confirm:not([inert]) [role="alert"]');
  assert.ok(await capture.evaluate(selector => document.querySelector(selector)?.disabled, push));
  yield { name: 'changed-during-confirmation', inspect: ['[role="dialog"].confirm'] };
  await capture.press('Escape');
  await settled();
  await gone('[role="dialog"].confirm');
  await focused(main);

  // A push that stops half way says what is out and goes on with the rest.
  await capture.component('ex-lead-next-demo', demo => { demo.fixture.leads.pushesBefore = 1; });
  await capture.click(main);
  await has(push);
  await settled();
  await capture.click(push);
  await reads('.confirm li:first-child', 'Pushed to');
  await reads('.confirm [role="alert"]', 'syntax-kit rejected the push');
  await settled();
  yield { name: 'half-pushed', inspect: ['[role="dialog"].confirm'] };
  await capture.press('Escape');
  await gone('[role="dialog"].confirm');
  await reads(card, 'Pushed elevenex. Not pushed: syntax-kit');
  await settled();
  yield { name: 'half-pushed-card', inspect: [card] };
  await capture.click(main);
  await has(push);
  await settled();
  await capture.click(push);
  await reads('ex-desk', 'Recently closed');
  await settled();
  yield { name: 'closed', inspect: ['ex-desk .overview'] };
  await open('ex-desk .part:last-child .won button');
  await capture.waitFor(() => !document.querySelector('ex-desk')?.textContent.includes('Recently closed'));

  // Before there is a plan the page is a plain chat.
  await capture.reducedMotion(true);
  await capture.viewport(930, 760);
  await scene('planning');
  await reads('ex-lead-outline [aria-current="page"]', 'Color every');
  await has('ex-session-chat ex-composer');
  await gone('ex-lead-strip');
  await settled();
  await closePanel();
  await gone('ex-lead-result, ex-lead-dock > *, ex-lead-place ex-skeleton');
  await capture.press('r');
  assert.equal(await count('ex-lead-result'), 0);
  await size();
  yield { name: 'plain-chat', inspect: ['ex-lead-place', 'ex-session-chat'] };
  await scene('building');
  await phase('building');
  await settled();
  assert.ok(await capture.evaluate(() => [...document.querySelectorAll('ex-goal-ring, ex-doing-line')].every(el => el.getAnimations({ subtree: true }).every(a => a.playState !== 'running'))));
  await reads('ex-lead-strip .tasks', '0 of 3 tasks');
  await size();
  yield { name: 'building', inspect: ['ex-lead-strip', 'ex-composer'] };

  // A question, answered with the keyboard alone in a narrow window.
  await capture.viewport(640, 780);
  await scene('question');
  await has(question);
  await settled();
  await closePanel();
  await size();
  yield { name: 'question-640', inspect: [question, 'ex-lead-strip', 'ex-composer'] };
  await capture.evaluate(() => document.querySelector('ex-lead-place h1').focus());
  await capture.press('c');
  await has(question + '.folded');
  await settled();
  yield { name: 'question-folded', inspect: [question] };
  await capture.press('q');
  await focused(question + ' h2 button');
  await capture.press('2');
  await reads(question + ' .option[aria-checked="true"]', 'In a file');
  await capture.press('e');
  await reads(question + ' .evidence', '12 test worlds');
  await capture.evaluate(() => document.querySelector('ex-lead-place h1').focus());
  await capture.press('Enter');
  await reads('ex-lead-dock .line', 'You chose In a file you pick');
  await gone(question);
  await settled();
  yield { name: 'answered', inspect: ['ex-lead-dock'] };
  await capture.click('ex-lead-dock .line button');
  await has(question);
  await reads('ex-session-chat .destination', 'About this question');
  await capture.fill('ex-session-chat ex-composer textarea', 'Can I change this later?');
  await capture.press('Enter');
  await capture.waitFor(() => [...document.querySelectorAll('ex-session-chat ex-message')].at(-1)?.textContent.includes('Can I change this later?'));
  await has(question);

  // 64 tasks in three repositories stay one calm list.
  await capture.viewport(1280, 820);
  await theme(true);
  await scene('long');
  await reads('ex-lead-place h1', 'Replace every date');
  if (!await count('ex-lead-progress')) await capture.click('[data-panel-tool="progress"]');
  await reads('ex-lead-progress', '29 more');
  await settled();
  assert.ok(await count('ex-lead-progress [data-worker]') < 20);
  await size();
  yield { name: 'many-tasks', inspect: ['ex-lead-progress', 'ex-lead-strip'] };
  await capture.reducedMotion(false);

  // When nobody is fixing the failed check any more, offer a way back in.
  await capture.viewport(1440, 900);
  await scene('failed');
  await phase('fixing');
  await capture.component('ex-lead-next-demo', demo => demo.fixture.liveSessionStatus(2110, 'done'));
  await phase('failed');
  await reads(card, 'Failed: Large files stay fast');
  await settled();
  yield { name: 'needs-work', inspect: [card] };
  await capture.click('.desk-link');
  await reads('ex-desk .concern', 'Needs work');
  await settled();
  assert.equal(await capture.evaluate(() => [...document.querySelectorAll('ex-desk .live')].some(row => row.textContent.includes('Color every language'))), false);
  await open('ex-desk .concern');
  await reads('ex-lead-result .hero', 'Ask for a fix');

  // Nothing at all: the first thing to do is to write. Escape leads to the Desk.
  await scene('empty');
  await has('ex-start-chat textarea');
  await capture.press('Escape');
  await has('ex-desk .blank .new');
  await theme(false);
  await settled();
  yield { name: 'empty-desk', inspect: ['ex-desk .blank'] };
  await capture.press('n');
  await has('ex-start-chat textarea');
  await capture.fill('ex-start-chat textarea', 'Redesign the status bar across the workspace');
  await capture.press('Enter');
  // The conversation is mounted behind the start view until both show the same.
  await gone('ex-start-chat');
  await reads('ex-lead-place h1', 'Redesign the status bar');
  await has('ex-session-chat ex-composer');
  await settled();
  assert.equal(await count('ex-lead-strip, ex-lead-result, ex-lead-dock > *'), 0);
  await size();
  yield { name: 'new-lead', inspect: ['ex-lead-place', 'ex-composer'] };

  // Restarted work has no live timer until a person resumes delivery.
  await has('ex-lead-place .path .dots'); await reads('ex-session-chat ex-turn', 'Working');
  await capture.component('ex-lead-next-demo', demo => {
    const task = demo.fixture.rows.tasks.find(row => row.name.startsWith('Redesign the status bar')).id;
    const session = demo.fixture.rows.sessions.find(row => row.taskId === task).id;
    demo.fixture.liveSessionStatus(session, 'done');
    demo.fixture.leads.message(task, { id: globalThis.crypto.randomUUID(), text: 'Check the colours', state: 'waiting', held: true, reply: '', tasks: [], at: Date.now() });
  });
  await capture.click('.desk-link');
  await reads('ex-desk-reply', 'Queue paused');
  await settled();
  assert.equal(await count('ex-desk-reply ex-live-clock'), 0);
  yield { name: 'queue-paused', inspect: ['ex-desk-reply'] };
  await open('ex-desk-reply .body button[data-variant="ghost"]');
  await reads('ex-lead-place h1', 'Redesign the status bar');
}
