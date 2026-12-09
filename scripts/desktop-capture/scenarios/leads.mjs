import assert from 'node:assert/strict';

/**
 * Leads composition (`/leads` preview, docs/leads-orchestration-plan.md §4, §11.2):
 * the one-scroll sidebar with 40 leads (sticky headings, no “Show more”), the Activity line, the decision lifecycle
 * (exact choice, failed save and Retry, conflict, withdrawal), the keyboard-only
 * Needs you queue, the empty queue, a narrow window and reduced motion, in both themes.
 * Run against the component preview: `--url http://127.0.0.1:4310`.
 */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/leads'; });
  await capture.waitFor(() => !!document.querySelector('ex-leads-demo ex-needs-you-list section'));
  await capture.evaluate(() => window.addEventListener('error', event => console.error(event.message)));

  const finish = async () => {
    await capture.settle();
    await capture.waitFor(() => document.getAnimations().every(animation =>
      !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
  };
  const reset = async () => {
    await capture.component('ex-leads-demo', component => component.reset());
    await capture.waitFor(() => document.querySelectorAll('ex-needs-you-list [data-needs-you-key]').length === 6);
    await finish();
  };
  const scene = async name => {
    await capture.click(`.controls [data-scene="${name}"]`);
    await finish();
  };
  /** Trusted clicks need the target on screen: scroll it to the middle of its scroller first. */
  const clickInView = async css => {
    await capture.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), css);
    await capture.settle();
    await capture.click(css);
  };
  const focusIsSafe = () => capture.evaluate(() => document.activeElement && document.activeElement !== document.body);

  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.reducedMotion(false);
    await capture.viewport(1440, 900);
    await reset();

    // Density (§4.2): the shell at 1440×900 (the preview's own chrome excluded), 40 leads, every
    // Needs you row and one open lead share one scroll region with no “Show more”; the TASKS heading
    // pins when you scroll to your tasks, and folding LEADS keeps its signal and brings tasks into view.
    const chrome = await capture.evaluate(() => Math.ceil(document.querySelector('ex-leads-demo .window').getBoundingClientRect().top));
    await capture.viewport(1440, 900 + chrome);
    await capture.component('ex-leads-demo', component => {
      component.selectLead('lead-4');
      component.setFold({ leadId: 'checkout', open: false });
      component.setFold({ leadId: 'lead-4', open: true });
    });
    await finish();
    const density = await capture.evaluate(() => {
      const outline = document.querySelector('.outline');
      const scrollers = [...outline.querySelectorAll('*')].filter(node => /auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1);
      const visibleNeeds = [...document.querySelectorAll('ex-needs-you-list [data-needs-you-key]')]
        .filter(row => row.closest('ex-fold').getBoundingClientRect().height > 1).length;
      const more = [...outline.querySelectorAll('button')].filter(button => !button.closest('[inert]') && /\bmore\b/i.test(button.textContent ?? ''));
      return { nested: scrollers.length, scrollTop: outline.scrollTop, visibleNeeds, more: more.length };
    });
    assert.equal(density.scrollTop, 0);
    assert.equal(density.nested, 0, 'the sidebar has one scroll region');
    assert.equal(density.visibleNeeds, 6, 'every Needs you row shows');
    assert.equal(density.more, 0, 'no “Show more” control');
    yield { name: `${theme}-lead-density`, inspect: ['.outline', 'ex-needs-you-list', 'ex-lead-outline', 'ex-task-list ex-task-group'] };
    // Halfway down the leads, the LEADS heading stays pinned at the top of the region.
    await capture.evaluate(() => { const outline = document.querySelector('.outline'); const rows = outline.querySelectorAll('ex-lead-outline ul.leads > li.lead'); outline.scrollTop += rows[20].getBoundingClientRect().top - outline.getBoundingClientRect().top; });
    await finish();
    const pinned = await capture.evaluate(() => {
      const outline = document.querySelector('.outline').getBoundingClientRect();
      const heading = document.querySelector('ex-lead-outline h3').getBoundingClientRect();
      return { top: Math.round(heading.bottom - heading.height + 12 - outline.top), bottom: Math.round(heading.bottom - outline.top) };
    });
    assert.deepEqual(pinned, { top: 0, bottom: 28 }, 'the LEADS heading sticks while its leads pass beneath');
    yield { name: `${theme}-leads-heading-pinned`, inspect: ['.outline'] };
    // Folding LEADS keeps the combined signal on its heading and brings your tasks up.
    await capture.evaluate(() => { document.querySelector('.outline').scrollTop = 0; });
    await capture.click('ex-lead-outline .heading'); await finish();
    const folded = await capture.evaluate(() => {
      const outline = document.querySelector('.outline').getBoundingClientRect();
      const box = document.querySelector('ex-task-list ex-task-group')?.getBoundingClientRect();
      return { signal: !!document.querySelector('ex-lead-outline h3 .combined'), label: document.querySelector('ex-lead-outline .heading').getAttribute('aria-label'), firstTaskVisible: !!box && box.top >= outline.top && box.top + 20 <= outline.bottom };
    });
    assert.equal(folded.signal, true, 'the folded heading carries the combined signal');
    assert.match(folded.label, /^Leads, \d+, /);
    assert.equal(folded.firstTaskVisible, true, 'folding LEADS brings your first task into view');
    yield { name: `${theme}-leads-folded`, inspect: ['.outline', 'ex-lead-outline h3'] };
    await capture.viewport(1440, 900);
    await reset();

    // The Activity line: silent updates collapse; a new one rolls the count; it opens in place.
    await capture.click('.controls [data-event="silent"]');
    await capture.waitFor(() => document.querySelector('ex-lead-activity .line')?.getAttribute('aria-label')?.startsWith('5 updates'));
    await capture.evaluate(() => document.querySelector('ex-lead-activity').scrollIntoView({ block: 'start' }));
    await finish();
    await capture.click('ex-lead-activity .line');
    await capture.waitFor(() => document.querySelector('ex-lead-activity .updates')?.hasAttribute('inert') === false);
    await finish();
    yield { name: `${theme}-activity-open`, selector: 'ex-lead-activity', inspect: ['ex-lead-activity .line', 'ex-lead-activity .updates'] };
    await capture.click('ex-lead-activity .line');

    // Exact choice (§11.2 #2): pick the non-suggested option in the lead's chat.
    await capture.evaluate(() => document.querySelector('ex-decision-card').scrollIntoView({ block: 'center' }));
    await finish();
    yield { name: `${theme}-decision-draft`, selector: 'ex-decision-card', inspect: ['ex-decision-card fieldset', 'ex-decision-card footer'] };
    await clickInView('ex-decision-card input[data-option="remove"]');
    await clickInView('ex-decision-card footer button[data-variant="primary"]');
    await capture.waitFor(() => document.querySelector('ex-decision-card')?.getAttribute('data-phase') === 'sent');
    const settled = await capture.evaluate(() => document.querySelector('ex-decision-card .settled-line').textContent.replace(/\s+/g, ' '));
    assert.match(settled, /You chose Remove it now/);
    assert.doesNotMatch(settled, /Keep it behind a shim/);
    await capture.waitFor(() => !document.querySelector('ex-needs-you-list [data-needs-you-key="decision:coupons-v1"]'));
    await capture.waitFor(() => document.querySelector('ex-decision-card')?.getAttribute('data-phase') === 'acted');
    await finish();
    yield { name: `${theme}-decision-acted`, selector: 'ex-decision-card', inspect: ['ex-decision-card .settled-line'] };

    // Keyboard-only queue: walk with J/K, answer with 2 and ↵, advance and announce.
    await reset();
    await scene('queue');
    await capture.waitFor(() => document.querySelector('ex-decision-queue h2')?.textContent.includes('1 of 6'));
    await capture.evaluate(() => document.querySelector('ex-decision-queue h3').focus());
    yield { name: `${theme}-queue-stuck`, inspect: ['ex-decision-queue .item-card', 'ex-decision-queue .bar'] };
    await capture.press('j');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-kind') === 'question');
    await capture.waitFor(() => document.activeElement?.tagName === 'H3' && document.activeElement.closest('ex-decision-card'));
    await finish();
    yield { name: `${theme}-queue-question`, inspect: ['ex-decision-queue ex-decision-card', 'ex-decision-queue .links'] };
    await capture.press('2');
    await capture.press('Enter');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-phase') === 'sent');
    assert.match(await capture.evaluate(() => document.querySelector('ex-decision-queue .settled-line').textContent), /You chose\s+Remove it now/);
    yield { name: `${theme}-queue-sent`, inspect: ['ex-decision-queue ex-decision-card'] };
    // It moves on to the next item (your own session's question) and announces it.
    await capture.waitFor(() => document.querySelector('ex-decision-queue h3')?.textContent.includes('Limits per merchant tier?'));
    await capture.waitFor(() => document.activeElement?.tagName === 'H3');
    assert.match(await capture.evaluate(() => document.querySelector('ex-decision-queue [aria-live]').textContent), /2 of 5: Limits per merchant tier\?/);
    assert.equal(await focusIsSafe(), true);
    await finish();
    yield { name: `${theme}-queue-session-fallback`, inspect: ['ex-decision-queue .item-card'] };

    // A default-branch merge never answers with ↵ or 1.
    await capture.press('j');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-kind') === 'approval');
    await capture.press('Enter');
    await capture.press('1');
    assert.equal(await capture.evaluate(() => document.querySelector('ex-decision-queue ex-decision-card').getAttribute('data-phase')), 'draft');
    await finish();
    yield { name: `${theme}-queue-approval`, inspect: ['ex-decision-queue ex-decision-card'] };

    // Failed save keeps the draft with Retry; Retry sends the same answer.
    await capture.press('j');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-kind') === 'plan');
    await capture.press('j');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-kind') === 'stuck');
    await capture.click('.controls [data-event="fail"]');
    await clickInView('ex-decision-queue input[data-option="everyone"]');
    await clickInView('ex-decision-queue ex-decision-card footer button[data-variant="primary"]');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-phase') === 'error');
    assert.equal(await capture.evaluate(() => document.querySelector('ex-decision-queue input[data-option="everyone"]').checked), true);
    await finish();
    yield { name: `${theme}-queue-failed-save`, inspect: ['ex-decision-queue ex-decision-card', 'ex-decision-queue .error'] };
    await clickInView('ex-decision-queue .error button');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-phase') === 'sent');
    assert.match(await capture.evaluate(() => document.querySelector('ex-decision-queue .settled-line').textContent), /For everyone/);

    // Conflict: another window answered first.
    await capture.component('ex-leads-demo', component => component.openQueue('decision:plan-dark'));
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-kind') === 'plan');
    await capture.click('.controls [data-event="conflict"]');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-phase') === 'conflict');
    assert.match(await capture.evaluate(() => document.querySelector('ex-decision-queue .settled-line').textContent), /Answered in another window/);
    // Capture before the queue moves on (QUEUE_SETTLE_MS).
    await capture.settle();
    yield { name: `${theme}-queue-conflict`, inspect: ['ex-decision-queue ex-decision-card'] };

    // Withdrawn while on it.
    await capture.component('ex-leads-demo', component => component.openQueue('decision:merge-angular'));
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-kind') === 'approval');
    await capture.click('.controls [data-event="withdraw"]');
    await capture.waitFor(() => document.querySelector('ex-decision-queue ex-decision-card')?.getAttribute('data-phase') === 'withdrawn');
    assert.match(await capture.evaluate(() => document.querySelector('ex-decision-queue .settled-line').textContent), /Withdrawn: you took Core and CLI over/);
    await capture.settle();
    yield { name: `${theme}-queue-withdrawn`, inspect: ['ex-decision-queue ex-decision-card'] };

    // Empty queue: nothing waiting, with what is still running.
    await capture.click('.controls [data-event="clear"]');
    await capture.waitFor(() => !!document.querySelector('ex-decision-queue .empty'));
    await capture.waitFor(() => !document.querySelector('ex-needs-you-list section'));
    assert.match(await capture.evaluate(() => document.querySelector('ex-decision-queue .empty').textContent), /Nothing waiting on you/);
    await finish();
    yield { name: `${theme}-queue-empty`, inspect: ['ex-decision-queue .empty'] };

    // Narrow window: the queue and the sidebar hold their layout.
    await reset();
    await capture.viewport(1000, 760);
    await scene('queue');
    await capture.component('ex-leads-demo', component => component.openQueue('decision:coupons-v1'));
    await capture.waitFor(() => !!document.querySelector('ex-decision-queue ex-decision-card'));
    await finish();
    const overflow = await capture.evaluate(() => {
      const card = document.querySelector('ex-decision-queue ex-decision-card').getBoundingClientRect();
      const main = document.querySelector('ex-decision-queue').getBoundingClientRect();
      return card.right <= main.right + 0.5 && card.left >= main.left - 0.5;
    });
    assert.equal(overflow, true);
    yield { name: `${theme}-narrow-queue`, inspect: ['ex-decision-queue', 'ex-decision-card footer', '.outline'] };
  }

  // Reduced motion: states apply at once; the settled line has no rise.
  await capture.theme('light');
  await capture.viewport(1440, 900);
  await capture.reducedMotion(true);
  await reset();
  await capture.evaluate(() => document.querySelector('ex-decision-card').scrollIntoView({ block: 'center' }));
  await clickInView('ex-decision-card input[data-option="shim"]');
  await clickInView('ex-decision-card footer button[data-variant="primary"]');
  await capture.waitFor(() => document.querySelector('ex-decision-card')?.getAttribute('data-phase') === 'sent');
  const animations = await capture.evaluate(() => document.querySelector('ex-decision-card .settled-line').getAnimations().length);
  assert.equal(animations, 0);
  await capture.settle();
  yield { name: 'light-reduced-motion-sent', inspect: ['ex-decision-card', 'ex-needs-you-list'] };
}
