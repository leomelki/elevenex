import assert from 'node:assert/strict';

/** Refresh and effort controls in the real picker with preview-owned catalog state. */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/agent-picker'; });
  await capture.waitFor(() => document.querySelector('ex-agent-picker-demo'));
  const menu = '.agent-settings';
  const trigger = 'ex-agent-picker > button';
  const refresh = menu + ' header .refresh';
  const filter = menu + ' .filter input';
  const range = menu + ' input[type="range"]';
  const thumb = menu + ' .thumb';
  const inspect = [menu, refresh, filter, range, thumb];
  const finish = () => capture.waitFor(() => document.getAnimations().every(animation =>
    !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
  const focus = selector => capture.evaluate(selector => document.querySelector(selector).focus(), selector);
  const focused = selector => capture.evaluate(selector => document.activeElement?.matches(selector), selector);
  const step = async (key, label) => {
    await capture.press(key);
    await capture.waitFor((range, label) => document.querySelector(range)?.getAttribute('aria-valuetext') === label, range, label);
  };
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.viewport(1000, 820);
    await capture.reducedMotion(false);
    await capture.component('ex-agent-picker-demo', c => {
      c.locked.set(false);
      c.failNextRefresh.set(true);
      c.agent.set({ harness: 'codex', mark: 'Cx', model: 'codex', thinking: 'high', plan: { win: 0.53 } });
      c.harnesses.update(harnesses => harnesses.map(harness => harness.id === 'codex' && harness.models.length === 3
        ? { ...harness, models: [...harness.models, ...Array.from({ length: 6 }, (_, index) => ({ id: 'extra-' + index, label: 'Model ' + (index + 1), thinking: [] }))] }
        : harness));
    });
    await capture.click(trigger);
    await capture.waitFor(() => document.activeElement?.matches('.agent-settings[aria-hidden="false"] .filter input'));
    await finish();
    assert.equal(await capture.evaluate(() => document.querySelector('.agent-settings .plan').textContent.trim()), '53% left');
    yield { name: theme + '-picker', selector: menu, inspect };

    await capture.fill(filter, 'no-match');
    assert.match(await capture.evaluate(() => document.querySelector('.agent-settings .empty').textContent), /No model matches/);
    yield { name: theme + '-empty-filter', selector: menu, inspect };
    await capture.fill(filter, 'Codex');
    await focus(refresh);
    await capture.press('Enter');
    await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-busy') === 'true', refresh);
    assert.equal(await focused(refresh), true);
    assert.equal(await capture.evaluate(selector => document.querySelector(selector).getAttribute('aria-disabled'), refresh), 'true');
    yield { name: theme + '-refreshing', selector: menu, inspect };
    await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-label') === 'Retry model refresh', refresh);
    await finish();
    assert.equal(await focused(refresh), true);
    assert.equal(await capture.evaluate(selector => document.querySelector(selector).value, filter), 'Codex');
    yield { name: theme + '-retry', selector: menu, inspect };
    await capture.press('Enter');
    await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-label') === 'Refresh models', refresh);
    assert.equal(await focused(refresh), true);

    await focus(range);
    await capture.motion.freeze();
    await step('Home', 'Minimal');
    await capture.motion.seek(50);
    const position = () => capture.evaluate(thumb => Number.parseFloat(getComputedStyle(document.querySelector(thumb)).left), thumb);
    const during = await position();
    assert.ok(during > 0, 'The thumb should still be traveling toward the first stop');
    yield { name: theme + '-effort-travel', selector: menu, inspect };
    await step('End', 'Extra high');
    const interrupted = await position();
    assert.ok(Math.abs(interrupted - during) < 1, 'Retargeting should start at the painted thumb position');
    await capture.motion.finish();
    await capture.motion.play();
    assert.ok(await position() > during);
    assert.equal(await focused(range), true);

    await capture.viewport(360, 760);
    await capture.reducedMotion(true);
    await finish();
    await step('Home', 'Minimal');
    assert.equal(await position(), 0);
    assert.equal(await capture.evaluate(selector => document.querySelector(selector).getAnimations({ subtree: true })
      .some(animation => animation.playState === 'running' && animation.effect?.target?.closest('ex-thinking-slider')), menu), false);
    yield { name: theme + '-narrow-reduced', selector: menu, inspect };
    await capture.press('Escape');
    await capture.waitFor(() => !document.querySelector('.agent-settings'));
    assert.equal(await focused(trigger), true);
  }
}
