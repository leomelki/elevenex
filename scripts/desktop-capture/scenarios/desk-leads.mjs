import assert from 'node:assert/strict';

/** Production workspace with the isolated preview adapter. Use the component preview URL. */
export default async function* (capture) {
  const has = selector => capture.waitFor(css => !!document.querySelector(css), selector);
  const reads = (selector, words) => capture.waitFor((css, text) => !!document.querySelector(css)?.textContent.includes(text), selector, words);
  const focused = () => capture.evaluate(() => document.activeElement?.textContent.trim() ?? '');
  const leads = (method, ...args) => capture.component('ex-connected-workspace-demo', (demo, [name, data]) => { demo.fixture.leads[name](...data); }, [method, args]);

  await capture.viewport(1440, 960);
  if (await capture.evaluate(() => location.pathname !== '/connected-workspace')) {
    await capture.evaluate(() => { location.href = '/connected-workspace'; });
  }
  await has('ex-workspace-navigation .desk-link');
  await leads('seed');
  await has('ex-lead-outline .row');
  await capture.click('.desk-link');
  await has('ex-desk .first');
  await capture.theme('dark');
  await capture.motion.finish();
  yield { name: 'desk', inspect: ['ex-desk .first', '.desk-link'] };

  // Enter opens what is first. Keys pick and walk the queue.
  await capture.press('Enter');
  await reads('ex-desk h1', 'retry stay safe');
  await capture.press('2');
  await reads('ex-desk .option[aria-checked="true"]', 'an hour');
  await capture.press('ArrowRight');
  await reads('ex-desk h1', 'gift card');
  await capture.press('ArrowLeft');
  await reads('ex-desk h1', 'retry stay safe');
  await capture.motion.finish();

  // A question back to the lead does not answer anything, and its reply comes here.
  await capture.press('/');
  await capture.fill('ex-desk ex-lead-answer textarea', 'Does an hour cover people on trains?');
  await capture.press('Enter');
  await has('ex-desk ex-lead-reply');
  assert.ok(await capture.evaluate(() => document.querySelector('ex-desk h1')?.textContent.includes('retry')));
  await leads('answer', 100, 'Mostly. Two came back later than an hour.');
  await reads('ex-desk ex-lead-reply', 'Two came back');
  await capture.motion.finish();
  yield { name: 'asked', inspect: ['ex-desk ex-lead-reply', 'ex-desk ex-lead-answer'] };

  // An answer brings the next question and can be taken back from where one is then.
  await capture.click('ex-desk ex-lead-answer .main');
  await reads('ex-desk h1', 'gift card');
  await has('.receipt');
  await capture.motion.finish();
  yield { name: 'answered', inspect: ['.receipt', 'ex-desk h1'] };
  await capture.click('.receipt button[data-size="sm"]');
  await reads('ex-desk h1', 'retry stay safe');
  await capture.motion.finish();

  // The whole goal: its conversation with the same question over the composer. The plan beside it shows what an option would change.
  await capture.click('ex-desk .whole');
  await has('ex-session-chat [chatComposer] > ex-lead-dock .question:not(.folded)');
  await has('#workspace-panel-progress [data-worker]');
  await has('ex-session-chat ex-turn');
  await capture.motion.finish();
  await capture.motion.freeze();
  await capture.press('2');
  await reads('ex-lead-progress .preview-of', 'an hour');
  yield* capture.frames('preview-motion', [0, 85, 205], ['ex-lead-progress .preview', 'ex-lead-place .path']);
  await capture.motion.finish();
  await capture.motion.play();
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-progress .preview').length), 1);
  yield { name: 'preview', inspect: ['ex-lead-place .path', 'ex-lead-progress .preview', 'ex-lead-dock .question', 'ex-session-chat'] };
  // Folded, it leaves the keys alone.
  await capture.press('c');
  await has('ex-lead-dock .question.folded');
  await capture.press('Enter');
  await capture.press('1');
  assert.ok(await capture.evaluate(() => document.querySelector('ex-lead-dock .question h2')?.textContent.includes('retry stay safe')));
  await capture.press('q');
  await has('ex-lead-dock .question:not(.folded)');
  await capture.press('r');
  await has('ex-lead-result .checks');
  await has('ex-lead-dock .question.folded');
  await capture.motion.finish();
  await capture.settle();
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-progress .preview').length), 0);
  await capture.fill('ex-session-chat ex-composer textarea', 'Measure this on one older device.');
  await reads('ex-session-chat .destination', 'About this result');
  await capture.theme('light');
  await capture.motion.finish();
  yield { name: 'result', inspect: ['ex-lead-result', 'ex-lead-progress', 'ex-session-chat'] };

  // A task of the goal: back and forward, then by hand, with a note that survives leaving.
  await capture.click('ex-lead-progress [data-worker="101"]');
  await has('ex-lead-place .assignment');
  await capture.press('ArrowLeft', 1);
  await has('ex-lead-strip');
  await capture.press('ArrowRight', 1);
  await has('ex-lead-place .take');
  await capture.motion.finish();
  await capture.click('ex-lead-place .take');
  await has('ex-lead-place .yours textarea');
  await capture.fill('ex-lead-place .yours textarea', 'Keep the next attempt local.');
  await capture.motion.finish();
  yield { name: 'takeover', inspect: ['ex-lead-place .assignment', 'ex-lead-place .yours'] };
  await capture.click('ex-workspace-task-header .path button');
  await has('ex-lead-strip');
  await capture.click('ex-lead-progress [data-worker="101"]');
  await capture.waitFor(() => document.querySelector('ex-lead-place .yours textarea')?.value === 'Keep the next attempt local.');
  await capture.click('ex-lead-place .yours button[data-variant="primary"]');
  await capture.waitFor(() => !document.querySelector('ex-lead-place .yours') && !!document.querySelector('ex-lead-place .take'));

  // One panel for every tool, including compact takeover and keyboard return.
  await capture.click('ex-workspace-task-header .path button');
  await has('ex-lead-strip');
  await capture.motion.finish();
  await capture.click('[data-panel-tool="changes"]');
  await has('#workspace-panel-changes:not([hidden])');
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-progress').length), 0);
  await capture.click('[data-panel-tool="progress"]');
  await has('ex-lead-progress');
  await capture.viewport(940, 760);
  await capture.reducedMotion(true);
  await capture.waitFor(() => document.querySelector('.workspace > main')?.hasAttribute('inert'));
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-place aside').length), 0);
  yield { name: 'compact', inspect: ['ex-lead-progress', 'ex-lead-place .path', 'ex-session-chat'] };
  assert.ok(await capture.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('.workspace > main')?.hasAttribute('inert'));

  // Escape first leaves the result, then the goal. N starts something new from anywhere, and Escape leaves everything as it was.
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('ex-lead-result'));
  await capture.press('Escape');
  await has('ex-desk .whole');
  await capture.press('n');
  await has('ex-lead-form.new-work textarea');
  await capture.fill('ex-lead-form.new-work textarea', 'Let four people sail together, invite friends with a link, and recover when somebody loses the connection.');
  await capture.waitFor(() => document.querySelector('ex-lead-form .types [aria-checked="true"]')?.textContent.includes('lead'));
  yield { name: 'new-goal', inspect: ['ex-lead-form textarea', 'ex-lead-form .types'] };
  await capture.press('Escape');
  await reads('ex-desk h1', 'retry stay safe');

  // Nothing left to decide.
  if (await capture.evaluate(() => !!document.querySelector('ex-desk ex-lead-reply button[aria-label="Mark reply as read"]'))) {
    await capture.click('ex-desk ex-lead-reply button[aria-label="Mark reply as read"]');
    await capture.waitFor(() => !document.querySelector('ex-desk ex-lead-reply'));
  }
  await leads('settle');
  await capture.press('Escape');
  await has('ex-desk .overview.clear');
  assert.match(await focused(), /Nothing needs you|goal is ready|new reply/);
  yield { name: 'clear', inspect: ['ex-desk .overview'] };

  // Without goals the Desk offers a start and the conversations there are. A failed read says so and can be repeated.
  await leads('clear');
  await has('ex-desk .blank .goal');
  await capture.viewport(640, 780);
  await capture.motion.finish();
  assert.ok(await capture.evaluate(() => [...document.querySelectorAll('ex-desk .scroll')].every(el => el.scrollWidth <= el.clientWidth + 2)));
  yield { name: 'no-goals', inspect: ['ex-desk .blank'] };
  await capture.press('ArrowDown');
  await capture.press('ArrowDown');
  await capture.press('Enter');
  await has('ex-session-chat ex-composer');
  await capture.viewport(1280, 800);
  await capture.click('.desk-link');
  await has('ex-desk .blank');
  await leads('failReads', true);
  await capture.component('ex-machine-workspace', workspace => workspace.leads.retry());
  await reads('ex-desk h1', 'could not be read');
  await capture.motion.finish();
  yield { name: 'desk-error', inspect: ['ex-desk .overview'] };
  await leads('failReads', false);
  await capture.click('ex-desk [data-row]');
  await has('ex-desk .blank');
}
