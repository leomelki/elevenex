import assert from 'node:assert/strict';

/** A long talk with a lead while ten agents come back. Production components and the isolated goal story. */
export default async function* (capture) {
  const talk = 'ex-session-chat .parent-conversation ', lines = talk + 'ex-agent-returns[data-chat-anchor]', line = lines + ' > ex-agent-return-line button';
  const reads = (css, words) => capture.waitFor((selector, text) => !!document.querySelector(selector)?.textContent.includes(text), css, words);
  const count = css => capture.evaluate(selector => document.querySelectorAll(selector).length, css);
  const settled = () => capture.motion.finish();
  const theme = dark => capture.component('ex-lead-next-demo', (demo, value) => demo.dark.set(value), dark);
  const labels = () => capture.evaluate(css => [...document.querySelectorAll(css)].map(row => row.getAttribute('aria-label')), line);
  const top = (css, index = 0) => capture.evaluate((css, index) => document.querySelectorAll(css)[index].getBoundingClientRect().top, css, index);
  const center = async (css, index = 0) => {
    await capture.evaluate((css, index) => document.querySelectorAll(css)[index].scrollIntoView({ block: 'center', behavior: 'instant' }), css, index);
    await settled();
  };
  const focused = words => capture.waitFor(text => (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '').includes(text), words);
  const open = async () => {
    await capture.component('ex-lead-next-demo', demo => demo.show('returns'));
    await reads(talk, 'It is ready for you');
    await settled();
  };
  const comeBack = step => capture.component('ex-lead-next-demo', (demo, step) => demo.fixture.comeBack(step), step);
  const fits = async () => assert.deepEqual(await capture.evaluate(css => [...document.querySelectorAll(css + ' button, ' + css + ' .report, ex-lead-strip, ex-lead-dock')]
    .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.localName, el.scrollWidth, el.clientWidth]), lines), []);

  await capture.viewport(1280, 860);
  await capture.waitFor(() => !!document.querySelector('ex-lead-next-demo'));
  await theme(false);
  await open();
  assert.deepEqual(await labels(), ['3 agents returned', '3 agents returned, 1 failed, 1 blocked', 'Check the result, shop, Claude Code: checks failed', '2 agents returned']);
  assert.deepEqual(await capture.evaluate(css => [...document.querySelectorAll(css)].map(row => row.textContent.trim()), talk + 'ex-message .content'),
    ['People should see every price in their own currency, on the site, in the app and on receipts.', 'Please round to whole numbers in Japan.', 'Is the page still fast?']);
  // A call the lead corrected itself is a fact for whoever looks, not a red one for everybody.
  assert.equal(await count(talk + '.work-item.failure'), 0);
  assert.equal(await count(talk + 'ex-turn-nav button'), 3);
  await fits();
  await center(line, 1);
  yield { name: 'light-1280', inspect: [lines, talk + 'ex-message'] };
  await theme(true);
  yield { name: 'dark-1280', inspect: [lines, talk + 'ex-message'] };

  // The keyboard opens a line, one report in it, and the way to its task. The line keeps its place.
  const group = lines + ':has(.problem)', before = await top(group);
  await capture.evaluate(css => document.querySelectorAll(css)[1].focus(), line);
  await capture.press('Enter');
  await capture.waitFor(css => document.querySelectorAll(css).length === 3, group + ' li ex-agent-return-line');
  await settled();
  assert.ok(Math.abs(await top(group) - before) <= 1, 'an opened line keeps its place');
  for (let step = 0; step < 3; step++) await capture.press('Tab');
  await focused('Codex: blocked');
  await capture.press('Enter');
  await reads(group + ' .report', 'the rate of the day it was paid');
  await capture.press('Tab');
  await focused('Open task');
  await settled();
  await center(group + ' .report');
  await fits();
  yield { name: 'dark-report', inspect: [group, group + ' .report'] };
  await capture.press('Enter');
  await reads('ex-lead-place .assignment', 'Print the price on every receipt');

  // More come back while somebody reads further up. They share a line, and what is read stays where it is.
  await theme(false);
  await open();
  await center(talk + 'ex-message', 1);
  const place = await top(talk + 'ex-message', 1);
  await comeBack(1);
  await capture.waitFor(css => [...document.querySelectorAll(css)].at(-1)?.getAttribute('aria-label') === 'Show the price in the app, shop, Antigravity: returned', line);
  await comeBack(2);
  await capture.waitFor(css => [...document.querySelectorAll(css)].at(-1)?.getAttribute('aria-label') === '2 agents returned', line);
  await settled();
  assert.equal(await count(talk + 'ex-turn.live'), 1);
  await comeBack(3);
  await reads(talk, 'Nothing changed.');
  await settled();
  assert.ok(Math.abs(await top(talk + 'ex-message', 1) - place) <= 1, 'what is being read stays where it is');
  assert.equal((await labels()).length, 5);

  // At the end the chat follows, and an opened line still keeps its place.
  await capture.component('ex-chat-scroll', scroll => scroll.scrollToEnd('instant'));
  await settled();
  const last = (await labels()).length - 1, end = await top(line, last);
  await capture.evaluate((css, index) => document.querySelectorAll(css)[index].focus(), line, last);
  await capture.press('Enter');
  await settled();
  assert.ok(Math.abs(await top(line, last) - end) <= 1, 'a line opened at the end keeps its place');
  yield { name: 'light-end', inspect: [lines] };

  // A narrow window, without motion.
  await capture.reducedMotion(true);
  await capture.viewport(640, 860);
  await open();
  if (await capture.evaluate(() => document.querySelector('.workspace > main')?.hasAttribute('inert'))) await capture.click('ex-workspace-panels button[aria-label="Close side panel"]');
  await settled();
  await center(line, 1);
  await fits();
  assert.ok(await capture.evaluate(css => [...document.querySelectorAll(css)].every(row => row.getBoundingClientRect().height < 30), line), 'a closed line is one line');
  yield { name: 'light-640', inspect: [lines, 'ex-lead-dock', 'ex-composer'] };
  await theme(true);
  await capture.evaluate(css => document.querySelectorAll(css)[2].focus(), line);
  await capture.press('Enter');
  await reads(lines + ' .report', 'shows the rate of today');
  await center(lines + ' .report');
  await fits();
  yield { name: 'dark-640-report', inspect: [lines] };
}
