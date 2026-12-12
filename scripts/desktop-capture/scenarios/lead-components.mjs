import assert from 'node:assert/strict';

/**
 * Production lead components on `/lead-components`: the 40-lead outline with
 * every lead shown, sticky rows and the folded heading's signal, the header's shrink order, the Tasks view (message
 * failure keeps the draft, take over passes focus), plans and WorkStart.
 * Run against the component preview: `--url http://127.0.0.1:<port>`.
 */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/lead-components'; });
  await capture.waitFor(() => document.querySelector('ex-lead-outline .lead-row'));
  const finish = async () => {
    await capture.waitFor(() => document.getAnimations().every(animation => !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
    await capture.settle();
  };
  const demo = (fn, data) => capture.component('ex-lead-components-demo', fn, data);
  const inspect = ['ex-lead-outline', 'ex-lead-header', 'ex-lead-tasks', 'ex-lead-plan'];

  for (const theme of ['light', 'dark']) {
    await capture.evaluate(() => location.reload());
    await capture.waitFor(() => document.querySelector('ex-lead-outline .lead-row'));
    await capture.theme(theme); await capture.reducedMotion(false); await capture.viewport(1440, 900);
    await demo(component => { component.scene.set('lead'); component.selectLead('checkout'); }); await finish();
    const shown = await capture.evaluate(() => document.querySelectorAll('ex-lead-outline ul.leads:not(.finished) > li.lead').length);
    assert.equal(shown > 6, true, 'every open lead shows, past the old cap of six');
    assert.equal(await capture.evaluate(() => !!document.querySelector('ex-lead-outline [data-focus-key="more-leads"]')), false, 'no “more leads” row');
    assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-lead-outline .entries ex-task-group').length > 0), true, 'started entries are TaskGroups');
    yield { name: `${theme}-lead-view-1440`, inspect };

    // The open lead's row sticks below the LEADS heading while its tasks pass beneath.
    await capture.evaluate(() => { const sidebar = document.querySelector('.sidebar'); const lead = sidebar.querySelector('ex-lead-outline .lead.open'); sidebar.scrollTop += lead.getBoundingClientRect().top - sidebar.getBoundingClientRect().top + 60; });
    await finish();
    const stuck = await capture.evaluate(() => ({ heading: Math.round(document.querySelector('ex-lead-outline h3').getBoundingClientRect().bottom), lead: Math.round(document.querySelector('ex-lead-outline .lead.open > .lead-row').getBoundingClientRect().top) }));
    assert.equal(stuck.lead, stuck.heading, 'the open lead row stays pinned right below the LEADS heading');
    yield { name: `${theme}-sticky-lead`, inspect: ['ex-lead-outline'] };
    await capture.evaluate(() => { document.querySelector('.sidebar').scrollTop = 0; });

    await capture.evaluate(() => document.querySelector('ex-lead-tasks [data-entry-key="webhooks"]').scrollIntoView({ block: 'center' }));
    await capture.hover('ex-lead-tasks [data-entry-key="webhooks"] .open');
    await capture.click('ex-lead-tasks [data-entry-key="webhooks"] [data-message-trigger] button'); await finish();
    await capture.fill('ex-lead-tasks [data-entry-key="webhooks"] input', 'Check the timing-safe compare');
    await capture.press('Enter');
    await capture.waitFor(() => !document.querySelector('ex-lead-tasks [data-entry-key="webhooks"] input')?.readOnly && !!document.querySelector('ex-lead-tasks [data-entry-key="webhooks"] ex-fold:not(.open)'));
    await capture.click('ex-lead-tasks [data-entry-key="webhooks"] [data-message-trigger] button'); await finish();
    await capture.fill('ex-lead-tasks [data-entry-key="webhooks"] input', 'Second message fails');
    await capture.press('Enter');
    await capture.waitFor(() => document.querySelector('ex-lead-tasks [data-entry-key="webhooks"] .hint.error'));
    await finish();
    assert.equal(await capture.evaluate(() => document.querySelector('ex-lead-tasks [data-entry-key="webhooks"] input').value), 'Second message fails');
    yield { name: `${theme}-message-failed-keeps-draft`, inspect: ['ex-lead-tasks [data-entry-key="webhooks"]'] };
    await capture.press('Escape'); await finish();

    await capture.evaluate(() => document.querySelector('ex-lead-tasks [data-entry-key="refunds"] .open').focus());
    await capture.press('Tab'); await capture.press('Tab');
    const focusedLabel = await capture.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.closest('ex-icon-button')?.getAttribute('label'));
    assert.match(String(focusedLabel), /Take over Refund rounding errors/);
    await capture.press('Enter'); await finish();
    await capture.waitFor(() => document.activeElement?.hasAttribute('data-cancel-task'));
    await capture.press('Tab'); await capture.press('Enter'); await finish();
    assert.equal(await capture.evaluate(() => document.activeElement?.closest('[data-entry-key]')?.getAttribute('data-entry-key')), 'contrast', 'focus passes to the next card');
    yield { name: `${theme}-took-over-focus-next`, inspect: ['ex-lead-tasks'] };

    await capture.viewport(1000, 760); await capture.reducedMotion(true); await finish();
    const header = await capture.evaluate(() => ({
      label: getComputedStyle(document.querySelector('ex-lead-header .label')).display,
      chip: getComputedStyle(document.querySelector('ex-lead-header .chip-text')).display,
    }));
    assert.equal(header.label, 'none', 'the progress label goes first');
    yield { name: `${theme}-narrow-reduced`, inspect };

    await demo(component => { component.scene.set('start'); component.mode.set('task'); component.draft.set('Fix the flaky test, and update the docs, and add a refund limit'); });
    await capture.viewport(1440, 900); await capture.reducedMotion(false); await finish();
    assert.match(await capture.evaluate(() => document.querySelector('ex-composer .send:not(.labelled)')?.getAttribute('aria-label') ?? ''), /Start task/);
    yield { name: `${theme}-workstart-task`, inspect: ['ex-work-start'] };
    await capture.click('ex-work-start .hint .link'); await finish();
    assert.equal(await capture.evaluate(() => document.activeElement?.closest('.switch') !== null && document.activeElement?.getAttribute('aria-checked')), 'true', 'focus moves to the Lead switch');
    assert.equal(await capture.evaluate(() => document.querySelector('ex-composer textarea')?.value), 'Fix the flaky test, and update the docs, and add a refund limit', 'the draft survives the switch');
    assert.match(await capture.evaluate(() => document.querySelector('ex-composer .send:not(.labelled)')?.getAttribute('aria-label') ?? ''), /Start lead/);
    yield { name: `${theme}-workstart-lead`, inspect: ['ex-work-start'] };
  }
}
