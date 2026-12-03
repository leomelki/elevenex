import assert from 'node:assert/strict';

/** Typed provider notices render as compact timeline rows; a user stop closes as Stopped, not Failed. */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/connected-workspace'; });
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  await capture.component('ex-machine-workspace', c => c.store.selectSession({ taskId: '11', sessionId: '101' }));
  const finish = async () => {
    await capture.settle();
    await capture.waitFor(() => document.getAnimations().every(a =>
      !Number.isFinite(a.effect?.getComputedTiming().endTime) || a.playState !== 'running'));
  };
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.viewport(1440, 960);
    await capture.reducedMotion(false);
    await capture.component('ex-connected-workspace-demo', c => c.fixture.chat.scenario('runtime-notices'));
    await capture.component('ex-session-chat', async c => { await c.store.refresh(); });
    await capture.waitFor(() => document.querySelectorAll('ex-turn').length === 2);
    await finish();
    // The stopped turn has no reply, so its outcome stays visible without opening Worked.
    const outcome = await capture.evaluate(() => {
      const turn = [...document.querySelectorAll('ex-turn')].at(-1);
      const box = turn.querySelector('.error');
      return { text: box?.textContent.trim() ?? '', failed: box?.classList.contains('failed') ?? null };
    });
    assert.match(outcome.text, /You stopped this turn/);
    assert.equal(outcome.failed, false, JSON.stringify(outcome));
    yield { name: `${theme}-stopped-turn`, inspect: ['ex-turn'] };

    await capture.evaluate(() => { const work = document.querySelector('ex-turn .work'); if (work.getAttribute('aria-expanded') !== 'true') work.click(); });
    await finish();
    await capture.evaluate(() => { const group = document.querySelector('ex-turn ex-work-timeline button.group'); if (group?.getAttribute('aria-expanded') !== 'true') group?.click(); });
    await finish();
    await capture.waitFor(() => /5 ?events/.test(document.querySelector('ex-turn button.group')?.textContent ?? ''));
    const summary = await capture.evaluate(() => document.querySelector('ex-turn button.group')?.textContent.replace(/ +/g, ' ').trim());
    assert.doesNotMatch(summary, /tool call/);
    const rows = await capture.evaluate(() => [...document.querySelector('ex-turn').querySelectorAll('ex-tool-step')]
      .map(step => ({ text: step.textContent.replace(/\s+/g, ' ').trim(), failed: !!step.querySelector('section.failed') })));
    assert.ok(rows.some(row => row.text.includes('Loaded skill frontend-design') && !row.failed), JSON.stringify(rows));
    assert.ok(rows.some(row => row.text.includes('Hook failed') && row.failed), JSON.stringify(rows));
    assert.ok(rows.some(row => row.text.includes('Retrying request') && !row.failed), JSON.stringify(rows));
    yield { name: `${theme}-notice-rows`, inspect: ['ex-turn ex-work-timeline'], metadata: { rows } };

    await capture.evaluate(() => [...document.querySelectorAll('ex-turn ex-work-timeline ex-tool-step .head')].find(head => head.textContent.includes('Retrying')).click());
    await finish();
    yield { name: `${theme}-notice-expanded`, inspect: ['ex-turn ex-work-timeline'] };

    await capture.viewport(760, 900);
    await capture.reducedMotion(true);
    await finish();
    yield { name: `${theme}-narrow-reduced-motion`, inspect: ['ex-turn'] };
  }
}
