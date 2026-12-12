import assert from 'node:assert/strict';

export default async function* panelResize(capture) {
  const handle = '[aria-label="Resize side panel"]';
  const shell = 'ex-app-shell';
  const workspace = `${shell} > .regions > .workspace`;
  const panel = `${workspace} > .panel`;
  const toggle = 'ex-workspace-task-header [aria-label="Toggle side panel"]';
  const finish = async () => {
    await capture.waitFor(() => document.getAnimations().every(animation =>
      !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
    await capture.settle();
  };
  const width = () => capture.evaluate(panel => document.querySelector(panel).clientWidth, panel);
  const mouse = (type, x, y) => capture.cdp('Input.dispatchMouseEvent', {
    type, x, y, button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  });
  await capture.viewport(1440, 900);
  await capture.cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await capture.evaluate(() => {
    if (location.pathname !== '/connected-workspace') location.href = '/connected-workspace';
  });
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  await capture.component('ex-machine-workspace', component => component.store.selectSession({ taskId: '11', sessionId: '101' }));
  await capture.waitFor(() => document.querySelector('ex-chat ex-turn'));
  await capture.click(toggle);
  await finish();
  assert.equal(await width(), 440);

  const startDrag = async () => {
    const bounds = await capture.rect(handle);
    const x = Math.round(bounds.x + bounds.width / 2);
    const y = Math.round(bounds.y + bounds.height / 2);
    await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await mouse('mousePressed', x, y);
    await capture.waitFor(() => document.querySelector('ex-app-shell').classList.contains('panel-resizing'));
    return { x, y };
  };
  let { x, y } = await startDrag();
  await mouse('mouseMoved', x - 144, y);
  await capture.waitFor(() => document.querySelector('ex-app-shell .panel').clientWidth === 584);
  assert.equal(await capture.evaluate(() => document.querySelector('ex-app-shell .panel').getAnimations().length), 0);
  yield { name: 'light-dragging', inspect: [handle, panel, 'ex-app-shell main'] };
  await mouse('mouseReleased', x - 144, y);
  await finish();
  assert.equal(await width(), 584);
  assert.equal(await capture.evaluate(() => document.activeElement?.getAttribute('role')), 'separator');

  ({ x, y } = await startDrag());
  await mouse('mouseMoved', x + 500, y);
  await capture.waitFor(() => document.querySelector('ex-app-shell .panel').clientWidth === 320);
  await capture.press('Escape');
  await mouse('mouseReleased', x + 500, y);
  await finish();
  assert.equal(await width(), 584);
  assert.equal(await capture.evaluate(() => document.querySelector('ex-app-shell').classList.contains('panel-resizing')), false);
  await capture.press('ArrowRight');
  await finish();
  assert.equal(await width(), 568);

  await capture.theme('dark');
  await capture.reducedMotion(true);
  await capture.press('End');
  const maximum = await capture.evaluate(() => Number(document.querySelector('[role="separator"]').getAttribute('aria-valuemax')));
  assert.equal(await width(), maximum);
  assert.ok((await capture.rect('ex-app-shell main')).width >= 360);
  yield { name: 'dark-keyboard-maximum', inspect: [handle, panel, 'ex-app-shell main'] };
  await capture.click(toggle);
  await finish();
  assert.equal(await width(), 0);
  assert.equal(await capture.evaluate(() => !!document.querySelector('[aria-label="Resize side panel"]')), false);
  await capture.click(toggle);
  await finish();
  assert.equal(await width(), maximum);
  await capture.viewport(880, 850);
  await finish();
  assert.ok(await width() < maximum);
  assert.ok((await capture.rect('ex-app-shell main')).width >= 220);
  await capture.viewport(640, 850);
  await finish();
  assert.equal(await capture.evaluate(() => document.querySelector('ex-app-shell main').inert &&
    !document.querySelector('[aria-label="Resize side panel"]')), true);
  yield { name: 'dark-compact-takeover', inspect: [panel, 'ex-app-shell main'] };
  await capture.viewport(1440, 900);
  await finish();
  assert.equal(await width(), maximum);
  await capture.click(handle);
  await capture.press('Enter');
  assert.equal(await width(), 440);

  const cue = `${workspace} .panel-expand-cue`;
  const armed = expected => capture.waitFor(expected =>
    document.querySelector('ex-app-shell').classList.contains('panel-expand-armed') === expected, expected);
  const cueOpacity = () => capture.evaluate(cue => Number(getComputedStyle(document.querySelector(cue)).opacity), cue);
  const inspect = [handle, panel, cue, `${shell} main`, `${shell} .peek`];
  for (const [theme, viewport, reduced] of [['light', 1440, false], ['dark', 760, true]]) {
    await capture.theme(theme);
    await capture.viewport(viewport, 850);
    await capture.reducedMotion(reduced);
    await finish();
    const splitWidth = await width();
    const max = await capture.evaluate(handle => Number(document.querySelector(handle).getAttribute('aria-valuemax')), handle);
    ({ x, y } = await startDrag());
    const limit = x - (max - splitWidth);
    await mouse('mouseMoved', limit - 40, y);
    await capture.waitFor(({ panel, max }) => document.querySelector(panel).clientWidth > max, { panel, max });
    await armed(false);
    assert.equal(await cueOpacity(), 0);

    if (!reduced) await capture.motion.freeze();
    await mouse('mouseMoved', limit - 120, y - 120);
    await armed(true);
    if (!reduced) {
      await capture.motion.seek(70);
      assert.ok(await cueOpacity() > 0 && await cueOpacity() < 1);
      yield { name: 'light-fullscreen-cue-entering', inspect };
      await capture.motion.finish();
      await capture.motion.play();
    }
    assert.equal(await cueOpacity(), 1);
    assert.equal(await capture.evaluate(cue => document.querySelector(cue).textContent.trim(), cue), '');
    assert.ok(await capture.evaluate(cue => !!document.querySelector(`${cue} ex-icon svg`), cue));
    assert.equal(await capture.evaluate(handle => document.querySelector(handle).getAttribute('aria-valuetext'), handle),
      'Release to go fullscreen');
    const cueBounds = await capture.rect(cue);
    const workspaceBounds = await capture.rect(workspace);
    const panelBounds = await capture.rect(panel);
    assert.ok(cueBounds.x >= workspaceBounds.x && cueBounds.x + cueBounds.width < panelBounds.x);
    yield { name: `${theme}-fullscreen-armed`, inspect };

    await mouse('mouseMoved', limit - 40, y);
    await armed(false);
    await finish();
    assert.equal(await cueOpacity(), 0);
    await mouse('mouseMoved', limit - 120, y);
    await armed(true);
    await finish();

    const stretchedWidth = await width();
    if (!reduced) await capture.motion.freeze();
    await mouse('mouseReleased', limit - 120, y);
    await capture.waitFor(() => document.querySelector('ex-app-shell main').inert);
    if (!reduced) {
      await capture.motion.seek(0);
      assert.ok(Math.abs(await width() - stretchedWidth) <= 1, 'Expansion begins at the released width');
      await capture.motion.seek(140);
      assert.ok(await width() > stretchedWidth);
      yield { name: 'light-fullscreen-mid-expansion', inspect };
      await capture.motion.finish();
      await capture.motion.play();
    }
    assert.ok(await width() > stretchedWidth);
    assert.equal(await cueOpacity(), 0);
    assert.equal(await capture.evaluate(() => document.activeElement?.getAttribute('aria-selected')), 'true');
    yield { name: `${theme}-fullscreen-settled`, inspect };
    await capture.click(`${shell} .peek`);
    await finish();
    assert.equal(await width(), splitWidth);
  }
}
