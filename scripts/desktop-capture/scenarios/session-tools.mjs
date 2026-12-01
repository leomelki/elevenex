import assert from 'node:assert/strict';

/** Real tool cards fed by bounded, provider-shaped preview receipts. */
export default async function* (capture) {
  await capture.evaluate(() => { if (location.pathname !== '/connected-workspace') location.href = '/connected-workspace'; });
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  await capture.component('ex-machine-workspace', component => component.store.selectSession({ taskId: '11', sessionId: '101' }));
  const mode = value => capture.component('ex-connected-workspace-demo', (component, value) => component.fixture.chat.scenario(value), value);
  const finish = async () => {
    await capture.settle();
    await capture.waitFor(() => document.getAnimations().every(animation => !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
  };
  const tool = index => `[data-work-step="${index === 23 ? 'example-live' : 'example-' + index}"] ex-tool-step`;
  const closedGroup = '[data-work-section="example-0"] .group-fold:not([inert]) .group[aria-expanded="false"]';
  const scroll = async selector => {
    await capture.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: 'center', behavior: 'instant' }), selector);
    await capture.settle();
  };
  const keyboardToggle = async selector => {
    await capture.evaluate(selector => document.querySelector(selector).focus({ preventScroll: true }), selector);
    await capture.press('Enter');
  };
  const hideReminder = async () => {
    if (await capture.evaluate(() => !!document.querySelector('ex-chat-scroll .reminder .hide')))
      await capture.click('ex-chat-scroll .reminder .hide');
  };
  const wheel = async (selector, deltaY) => {
    const point = await capture.evaluate(selector => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      const center = { x: x + width / 2, y: y + height / 2 };
      if (!document.elementFromPoint(center.x, center.y)?.closest(selector)) throw new Error('Diff is covered');
      return center;
    }, selector);
    await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY });
  };
  const checkDiffScroll = async (selector, overflow, innerEdge, deltaY, scrollTarget) => {
    await scroll(selector);
    await hideReminder();
    const before = await capture.evaluate((selector, overflow, innerEdge) => {
      const diff = document.querySelector(selector);
      const chat = diff.closest('ex-chat-scroll .viewport');
      if ((diff.scrollHeight > diff.clientHeight) !== overflow) throw new Error('Unexpected diff height');
      diff.scrollTop = innerEdge === 'bottom' ? diff.scrollHeight : 0;
      return { diff: diff.scrollTop, chat: chat.scrollTop };
    }, selector, overflow, innerEdge);
    await capture.settle();
    await wheel(selector, deltaY);
    await capture.waitFor((selector, before, deltaY, scrollTarget) => {
      const diff = document.querySelector(selector);
      const chat = diff.closest('ex-chat-scroll .viewport');
      const current = scrollTarget === 'diff' ? diff.scrollTop : chat.scrollTop;
      return (current - before[scrollTarget]) * Math.sign(deltaY) > 0;
    }, selector, before, deltaY, scrollTarget);
    await capture.settle();
    const stationary = scrollTarget === 'diff' ? 'chat' : 'diff';
    assert.equal(await capture.evaluate((selector, stationary) => {
      const diff = document.querySelector(selector);
      return (stationary === 'diff' ? diff : diff.closest('ex-chat-scroll .viewport')).scrollTop;
    }, selector, stationary), before[stationary]);
  };
  const examples = [
    ['command', '12 tests passed.', true],
    ['read', 'return provider.charge(request);', true],
    ['edit', 'const claim = await retries.claim(key);', true],
    ['search', 'src/payments/retry.spec.ts', true],
    ['write', 'export interface Claim', false],
    ['files', 'src/jobs/retry.ts', false],
    ['notebook', 'retries.groupby', true],
    ['web-search', 'Idempotent requests', true],
    ['web-fetch', '24 hours', false],
    ['patch', 'src/payments/claim.ts', true],
    ['agent', 'Cancellation does not release', true],
    ['todos', 'Document the retention period', true],
    ['collaboration', 'No duplicate provider calls found.', false],
    ['question', 'How long should a retry claim remain valid?', false],
    ['plan-mode', 'Entered plan mode.', false],
    ['plan-review', 'Claim the key atomically.', false],
    ['workspace', 'fix/retry-safety', false],
    ['language-server', 'src/payments/retry.spec.ts', false],
    ['skill', 'payment safety review instructions', false],
    ['mcp', 'Prevent duplicate charges', true],
    ['unknown', 'Payments API', true],
    ['failed-command', 'Dependency cache is missing.', true],
    ['shortened-output', 'Request 1:', true],
  ];

  for (const theme of ['light', 'dark']) {
    await capture.viewport(1440, 960);
    await capture.theme(theme);
    await capture.reducedMotion(theme === 'dark');
    await mode('tools');
    await hideReminder();
    await capture.waitFor(() => document.querySelector('ex-turn .answer')?.textContent.includes('offline run'));
    await finish();
    if (await capture.evaluate(() => document.querySelector('ex-turn .work').getAttribute('aria-expanded') !== 'true'))
      await capture.click('ex-turn .work');
    await finish();
    assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-work-timeline ex-tool-step').length), examples.length);
    await capture.waitFor(() => document.querySelector('[data-work-section="example-0"] .group-fold:not([inert])'));
    if (await capture.evaluate(selector => !!document.querySelector(selector), closedGroup))
      await capture.click(closedGroup);
    await finish();
    await scroll(tool(2));
    await hideReminder();
    assert.equal(await capture.evaluate(selector => {
      const command = document.querySelector(selector + ' .target');
      return command.textContent === 'pnpm test retry --runInBand' &&
        getComputedStyle(command).fontVariantLigatures === 'none';
    }, tool(0)), true);
    yield { name: `${theme}-collapsed-activity`, inspect: [tool(0), tool(1), tool(2), tool(3)] };

    for (let index = 0; index < examples.length; index++) {
      const [name, expected, screenshot] = examples[index];
      const selector = tool(index);
      await scroll(selector + ' .head');
      if (await capture.evaluate(selector => document.querySelector(selector + ' .head').getAttribute('aria-expanded') === 'true', selector)) {
        await keyboardToggle(selector + ' .head');
        await finish();
      }
      await keyboardToggle(selector + ' .head');
      await finish();
      assert.equal(await capture.evaluate(selector => document.querySelector(selector + ' .head').getAttribute('aria-expanded'), selector), 'true');
      const primary = await capture.evaluate(selector => [...document.querySelectorAll(selector + ' .tool-preview ex-tool-block, ' + selector + ' .tool-preview ex-shell-tool')].map(block => block.textContent).join('\n'), selector);
      assert.ok(primary.trim(), `${name}: missing primary preview`);
      assert.ok(primary.includes(expected), `${name}: missing primary evidence ${expected}`);
      assert.equal(await capture.evaluate(selector => !!document.querySelector(selector + ' summary'), selector), false);
      const size = await capture.evaluate(selector => Math.ceil(document.querySelector(selector + ' .tool-content').getBoundingClientRect().height), selector);
      const maxHeight = name.includes('command') || name === 'patch' ? 450 : 380;
      assert.ok(size <= maxHeight, `${name}: default content is ${size}px high`);
      if (name === 'command') {
        assert.match(primary, /12 tests passed\./);
        assert.match(primary, /pnpm test retry/);
        assert.equal(await capture.evaluate(selector => document.querySelector(selector + ' .exit-code')?.textContent, selector), 'Exit 0');
      }
      if (name === 'edit') {
        assert.match(primary, /const claim = await retries\.claim\(key\);/);
        assert.equal(await capture.evaluate(selector => document.querySelectorAll(selector + ' .tool-preview .diff-line').length >= 2, selector), true);
      }
      if (name === 'patch') {
        const short = selector + ' .tool-preview ex-tool-block:nth-of-type(1) .diff';
        const long = selector + ' .tool-preview ex-tool-block:nth-of-type(2) .diff';
        await checkDiffScroll(short, false, 'top', 60, 'chat');
        await checkDiffScroll(long, true, 'top', 60, 'diff');
        await checkDiffScroll(long, true, 'bottom', 60, 'chat');
        await checkDiffScroll(long, true, 'top', -60, 'chat');
      }
      if (name === 'todos') {
        assert.match(primary, /Verify failure recovery/);
        assert.match(primary, /Document the retention period/);
        assert.match(primary, /Reproduce the race/);
        assert.equal(await capture.evaluate(selector => document.querySelectorAll(selector + ' .tool-preview .tool-rows ex-status-glyph').length, selector), 4);
      }
      if (name === 'mcp') {
        assert.match(primary, /Prevent duplicate charges/);
        assert.match(primary, /In progress/);
        assert.match(primary, /PAY-218/);
        assert.equal(primary.match(/PAY-218/g)?.length, 1);
      }
      if (name === 'failed-command') {
        assert.match(primary, /Dependency cache is missing/);
        assert.equal(await capture.evaluate(selector => !!document.querySelector(selector + ' section.failed'), selector), true);
      }
      if (screenshot) {
        await scroll(selector);
        await hideReminder();
        await finish();
        yield {
          name: `${theme}-${name}`,
          selector: name === 'shortened-output' ? undefined : selector,
          inspect: [selector, selector + ' .tool-preview'],
          metadata: { defaultHeight: size },
        };
      }

      if (name === 'unknown') {
        assert.equal(await capture.evaluate(() => window.__toolExecuted === true), false);
        assert.equal(await capture.evaluate(selector => document.querySelectorAll(selector + ' script').length, selector), 0);
      }
      if (name === 'shortened-output')
        assert.match(await capture.evaluate(selector => document.querySelector(selector + ' .notice').textContent, selector), /shortened/i);
      if (name === 'shortened-output') {
        const fullOutput = selector + ' .full-content button';
        const dialog = '[role="dialog"][aria-label="Full transcript content"]';
        await scroll(fullOutput);
        await capture.click(fullOutput);
        await capture.waitFor(dialog => document.querySelector(dialog + ' pre')?.textContent.includes('Request 1:'), dialog);
        assert.equal(await capture.evaluate(dialog => document.querySelector(dialog + ' [role=radiogroup]'), dialog), null);
        await capture.press('Escape');
        await capture.waitFor((dialog, opener) => !document.querySelector(dialog) && document.activeElement.matches(opener), dialog, fullOutput);
      }
      await scroll(selector + ' .head');
      await keyboardToggle(selector + ' .head');
      await finish();
      assert.equal(await capture.evaluate(selector => !!document.querySelector(selector + ' ex-tool-content')?.closest('ex-fold[inert]'), selector), true);
    }

    await capture.viewport(1000, 760);
    await capture.reducedMotion(true);
    const edit = tool(2);
    await scroll(edit + ' .head');
    await keyboardToggle(edit + ' .head');
    await finish();
    await scroll(edit);
    assert.equal(await capture.evaluate(selector => {
      const card = document.querySelector(selector + ' .tool-content');
      return card.scrollWidth <= card.clientWidth + 1;
    }, edit), true);
    await checkDiffScroll(edit + ' .tool-preview .diff', false, 'top', -60, 'chat');
    await scroll(edit);
    yield { name: `${theme}-narrow-diff-reduced-motion`, inspect: [edit, 'ex-composer'] };

    const longRead = tool(22) + ' .head';
    await scroll(longRead);
    assert.equal(await capture.evaluate(selector => {
      const row = document.querySelector(selector);
      const target = row.querySelector('[title$="/retry-load.txt"]');
      const filename = target?.querySelector('.filename');
      const action = row.querySelector('.verb');
      return !!filename && filename.textContent === 'retry-load.txt' &&
        filename.scrollWidth <= filename.clientWidth + 1 &&
        action.scrollWidth <= action.clientWidth + 1 &&
        row.scrollWidth <= row.clientWidth + 1;
    }, longRead), true);
    yield { name: `${theme}-narrow-long-target`, inspect: [longRead] };

    await capture.evaluate(() => document.querySelector('ex-composer textarea').focus());
    await mode('tools-running');
    await capture.waitFor(() => document.querySelector('ex-turn .answer')?.textContent.includes('still running'));
    await finish();
    await hideReminder();
    const live = '[data-work-step="example-live"] ex-tool-step';
    if (await capture.evaluate(selector => !!document.querySelector(selector), closedGroup)) {
      await scroll(closedGroup);
      await capture.click(closedGroup);
    }
    await finish();
    await capture.waitFor(() => document.querySelector('[data-work-step="example-live"] ex-tool-step'));
    await scroll(live + ' .head');
    await keyboardToggle(live + ' .head');
    await finish();
    assert.equal(await capture.evaluate(selector => !!document.querySelector(selector + ' section.running'), live), true);
    assert.match(await capture.evaluate(selector => document.querySelector(selector + ' .head').textContent, live), /pnpm test retry --watch/);
    assert.match(await capture.evaluate(selector => document.querySelector(selector + ' .shell-preview').textContent, live), /Waiting for output/);
    await scroll(live);
    await finish();
    yield { name: `${theme}-running-input`, selector: live, inspect: [live] };
    await mode('tools-incomplete');
    await capture.waitFor(() => document.querySelector('[aria-label="Completion unknown"]'));
    await finish();
    assert.equal(await capture.evaluate(() => document.querySelector('[data-work-step="example-live"] ex-tool-step').contains(document.activeElement)), true);
    const incomplete = tool(23);
    await scroll(incomplete + ' .head');
    await hideReminder();
    if (await capture.evaluate(selector => document.querySelector(selector + ' .head').getAttribute('aria-expanded') !== 'true', incomplete)) {
      await keyboardToggle(incomplete + ' .head');
    }
    await finish();
    assert.equal(await capture.evaluate(selector => document.querySelector(selector + ' .verb').textContent, incomplete), 'Run command');
    await scroll(incomplete);
    await finish();
    yield { name: `${theme}-completion-unknown`, selector: incomplete, inspect: [incomplete] };
    await capture.reducedMotion(false);
  }
}
